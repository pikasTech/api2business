package temporalworker

import (
	"context"
	"errors"
	"testing"

	commonpb "go.temporal.io/api/common/v1"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	workflowpb "go.temporal.io/api/workflow/v1"
	service "go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/client"
)

type scheduleStartClient struct {
	client.Client
	status            enumspb.WorkflowExecutionStatus
	readErr, startErr error
	reads, starts     int
	options           client.StartWorkflowOptions
}

func (c *scheduleStartClient) DescribeWorkflowExecution(_ context.Context, id, run string) (*service.DescribeWorkflowExecutionResponse, error) {
	if id != "schedule" || run != "" {
		panic("expected current execution of schedule")
	}
	c.reads++
	if c.readErr != nil {
		return nil, c.readErr
	}
	return &service.DescribeWorkflowExecutionResponse{WorkflowExecutionInfo: &workflowpb.WorkflowExecutionInfo{Status: c.status}}, nil
}

func (c *scheduleStartClient) ExecuteWorkflow(_ context.Context, opts client.StartWorkflowOptions, name any, args ...any) (client.WorkflowRun, error) {
	if name != "refresh" || len(args) != 1 || args[0] != (ScheduleInput{Scope: "one"}) {
		panic("changed schedule input")
	}
	c.starts++
	c.options = opts
	return nil, c.startErr
}

func TestScheduleStart(t *testing.T) {
	const running = enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING
	unavailable := serviceerror.NewUnavailable("description unavailable")
	startFailure := errors.New("start failed")
	for _, tc := range []struct {
		name              string
		status            enumspb.WorkflowExecutionStatus
		readErr, startErr error
		replace           bool
		reads, starts     int
		wantErr           error
	}{
		{"healthy", running, nil, nil, false, 1, 0, nil},
		{"replace", running, nil, nil, true, 0, 1, nil},
		{"completed", enumspb.WORKFLOW_EXECUTION_STATUS_COMPLETED, nil, nil, false, 1, 1, nil},
		{"failed", enumspb.WORKFLOW_EXECUTION_STATUS_FAILED, nil, nil, false, 1, 1, nil},
		{"unknown", 0, nil, nil, false, 1, 1, nil},
		{"missing", 0, serviceerror.NewNotFound("missing"), nil, false, 1, 1, nil},
		{"unavailable", 0, unavailable, nil, false, 1, 1, nil},
		{"race", 0, serviceerror.NewNotFound("missing"), &serviceerror.WorkflowExecutionAlreadyStarted{}, false, 1, 1, nil},
		{"start error", 0, unavailable, startFailure, false, 1, 1, startFailure},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &scheduleStartClient{status: tc.status, readErr: tc.readErr, startErr: tc.startErr}
			opts := cadenceScheduleOptions("schedule", "queue", tc.replace)
			err := startWorkflow(context.Background(), c, opts, "refresh", ScheduleInput{Scope: "one"})
			if !errors.Is(err, tc.wantErr) || c.reads != tc.reads || c.starts != tc.starts {
				t.Fatalf("reads=%d starts=%d err=%v", c.reads, c.starts, err)
			}
			if c.starts > 0 && (c.options.ID != opts.ID || c.options.TaskQueue != opts.TaskQueue || c.options.WorkflowIDConflictPolicy != opts.WorkflowIDConflictPolicy || c.options.WorkflowIDReusePolicy != opts.WorkflowIDReusePolicy) {
				t.Fatal("changed start options")
			}
		})
	}
}

type cancellingLookup struct {
	*scheduleStartClient
	cancel context.CancelFunc
}

func (c cancellingLookup) DescribeWorkflowExecution(ctx context.Context, id, run string) (*service.DescribeWorkflowExecutionResponse, error) {
	c.cancel()
	return nil, ctx.Err()
}

func TestScheduleShutdownDoesNotRestart(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := cancellingLookup{&scheduleStartClient{}, cancel}
	err := startWorkflow(ctx, c, scheduleOptions("schedule", "queue"), "refresh", ScheduleInput{Scope: "one"})
	if !errors.Is(err, context.Canceled) || c.starts != 0 {
		t.Fatalf("starts=%d err=%v", c.starts, err)
	}
}

type scheduleWatchClient struct {
	client.Client
	active        map[string]bool
	starts, stops []string
}

func (c *scheduleWatchClient) DescribeWorkflowExecution(_ context.Context, id, run string) (*service.DescribeWorkflowExecutionResponse, error) {
	if !c.active[id] {
		return nil, serviceerror.NewNotFound("missing")
	}
	return &service.DescribeWorkflowExecutionResponse{WorkflowExecutionInfo: &workflowpb.WorkflowExecutionInfo{
		Status: enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING, Execution: &commonpb.WorkflowExecution{WorkflowId: id, RunId: "current-" + id},
	}}, nil
}

func (c *scheduleWatchClient) ExecuteWorkflow(_ context.Context, opts client.StartWorkflowOptions, _ any, _ ...any) (client.WorkflowRun, error) {
	c.starts = append(c.starts, opts.ID)
	c.active[opts.ID] = true
	return nil, nil
}

func (c *scheduleWatchClient) TerminateWorkflow(_ context.Context, id, run, reason string, _ ...any) error {
	if run != "current-"+id {
		return errors.New("termination must be bound to the observed run")
	}
	c.stops = append(c.stops, id)
	delete(c.active, id)
	return nil
}

func TestWatchdogRechecksEnabledAndDisabledSchedules(t *testing.T) {
	cfg := Config{
		TaskQueue: "queue", ScoreScheduleWorkflowID: "base", AutomaticRefreshEnabled: true, RefreshIntervalMinutes: 3,
		QuotaIntervalSeconds: 300, BugTeamCostMonitorEnabled: true, BugTeamCostIntervalSeconds: 60,
		V2ScopeNames: []string{"on", "off"}, V2IdleProbeScopes: []string{"on"}, V2PriorityAutomationScopes: []string{"on"}, V2ModelSyncScopes: []string{"on"},
	}
	c := &scheduleWatchClient{active: map[string]bool{}}
	tick := func() {
		t.Helper()
		if err := ensureSchedules(context.Background(), c, cfg, false); err != nil {
			t.Fatal(err)
		}
	}
	tick()
	if len(c.starts) != 6 || len(c.active) != 6 {
		t.Fatalf("first tick: %v", c.starts)
	}
	c.starts = nil
	tick()
	if len(c.starts) != 0 || len(c.stops) != 0 {
		t.Fatalf("repeated tick: starts=%v stops=%v", c.starts, c.stops)
	}
	missing, disabled := v2IdleProbeWorkflowID("base", "on"), v2ModelSyncWorkflowID("base", "off")
	delete(c.active, missing)
	c.active[disabled] = true
	tick()
	if len(c.starts) != 1 || c.starts[0] != missing || len(c.stops) != 1 || c.stops[0] != disabled {
		t.Fatalf("recovery: starts=%v stops=%v", c.starts, c.stops)
	}
}
