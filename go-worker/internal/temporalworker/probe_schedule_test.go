package temporalworker

import (
	"context"
	"errors"
	"testing"

	commonpb "go.temporal.io/api/common/v1"
	enumspb "go.temporal.io/api/enums/v1"
	historypb "go.temporal.io/api/history/v1"
	"go.temporal.io/api/serviceerror"
	taskpb "go.temporal.io/api/taskqueue/v1"
	service "go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/converter"
	"google.golang.org/grpc"
)

type probeHistoryClient struct {
	client.Client
	handler *probeHistoryService
}

func (c probeHistoryClient) WorkflowService() service.WorkflowServiceClient { return c.handler }

type probeHistoryService struct {
	service.WorkflowServiceClient
	request *service.GetWorkflowExecutionHistoryRequest
	start   *historypb.WorkflowExecutionStartedEventAttributes
	err     error
}

func (s *probeHistoryService) GetWorkflowExecutionHistory(_ context.Context, req *service.GetWorkflowExecutionHistoryRequest, _ ...grpc.CallOption) (*service.GetWorkflowExecutionHistoryResponse, error) {
	s.request = req
	return &service.GetWorkflowExecutionHistoryResponse{History: &historypb.History{Events: []*historypb.HistoryEvent{
		{Attributes: &historypb.HistoryEvent_WorkflowExecutionStartedEventAttributes{WorkflowExecutionStartedEventAttributes: s.start}},
	}}}, s.err
}

func TestProbeRestartPreservesTimerUnlessInputChanged(t *testing.T) {
	cfg := Config{Namespace: "ns", TaskQueue: "queue"}
	original := ScheduleInput{Scope: "opencode-free", IntervalMS: 3600000, RoundTimeoutMS: 90000, MaximumAttempts: 1, ActivityStartToCloseTimeout: "1m"}
	payload, err := converter.GetDefaultDataConverter().ToPayloads(original)
	if err != nil {
		t.Fatal(err)
	}
	history := &probeHistoryService{start: &historypb.WorkflowExecutionStartedEventAttributes{
		WorkflowType: &commonpb.WorkflowType{Name: probeWorkflowName}, TaskQueue: &taskpb.TaskQueue{Name: cfg.TaskQueue}, Input: payload,
	}}
	c := probeHistoryClient{handler: history}
	check := func(want ScheduleInput, startup, replace bool) {
		t.Helper()
		history.request = nil
		options := probeScheduleOptions(c, cfg, "probe", want, startup)
		if options.ID != "probe" || options.TaskQueue != cfg.TaskQueue || (options.WorkflowIDConflictPolicy == enumspb.WORKFLOW_ID_CONFLICT_POLICY_TERMINATE_EXISTING) != replace {
			t.Fatalf("unexpected schedule options: %#v", options)
		}
		if !startup && history.request != nil {
			t.Fatal("watchdog read history")
		}
		if startup && (history.request.GetMaximumPageSize() != 1 || history.request.GetNamespace() != "ns" || history.request.GetExecution().GetWorkflowId() != "probe") {
			t.Fatal("expected scoped first event only")
		}
	}
	check(original, true, false)
	changed := original
	changed.IntervalMS++
	check(changed, true, true)
	check(changed, false, false)
	changed = original
	changed.RoundTimeoutMS++
	check(changed, true, true)
	cfg.TaskQueue = "new"
	check(original, true, true)
	history.err = serviceerror.NewNotFound("missing")
	check(original, true, false)
	history.err = errors.New("temporary")
	check(original, true, false)
	history.err = nil
	history.start.Input = nil
	check(original, true, false)
	history.start = nil
	check(original, true, false)
}
