package temporalworker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	commonpb "go.temporal.io/api/common/v1"
	historypb "go.temporal.io/api/history/v1"
	"go.temporal.io/api/serviceerror"
	workflowservice "go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/converter"
)

const scheduleReadTimeout = 2 * time.Second
const probeWorkflowName = "upstreamSchedulingV2IdleProbeScheduleWorkflow"

// A restarted worker must not cancel an in-flight probe or reset its timer.
// Compare the original input, including after ContinueAsNew, without fetching
// completed activities or depending on the API's history cache.
func probeScheduleChanged(start *historypb.WorkflowExecutionStartedEventAttributes, queue string, want ScheduleInput) (bool, error) {
	if start.GetWorkflowType().GetName() != probeWorkflowName || start.GetTaskQueue().GetName() == "" || len(start.GetInput().GetPayloads()) != 1 {
		return false, errors.New("unrecognized probe schedule")
	}
	var current ScheduleInput
	if err := converter.GetDefaultDataConverter().FromPayloads(start.GetInput(), &current); err != nil {
		return false, err
	}
	return current != want || start.GetTaskQueue().GetName() != queue, nil
}

func probeScheduleOptions(c client.Client, cfg Config, id string, input ScheduleInput, startup bool) client.StartWorkflowOptions {
	keep := scheduleOptions(id, cfg.TaskQueue)
	if !startup {
		return keep
	}
	ctx, cancel := context.WithTimeout(context.Background(), scheduleReadTimeout)
	defer cancel()
	response, err := c.WorkflowService().GetWorkflowExecutionHistory(ctx, &workflowservice.GetWorkflowExecutionHistoryRequest{
		Namespace: cfg.Namespace, Execution: &commonpb.WorkflowExecution{WorkflowId: id}, MaximumPageSize: 1,
	})
	var missing *serviceerror.NotFound
	if errors.As(err, &missing) {
		return keep
	}
	var changed bool
	if err == nil {
		events := response.GetHistory().GetEvents()
		if len(events) == 0 {
			err = errors.New("missing start event")
		} else {
			changed, err = probeScheduleChanged(events[0].GetWorkflowExecutionStartedEventAttributes(), cfg.TaskQueue, input)
		}
	}
	if err != nil {
		// Starting without replacement still restores a missing schedule.
		fmt.Fprintf(os.Stderr, "{\"ok\":false,\"component\":\"probe-schedule-input\",\"scope\":%q,\"reason\":\"%T\",\"action\":\"preserve-running\",\"valuesPrinted\":false}\n", input.Scope, err)
		return keep
	}
	return cadenceScheduleOptions(id, cfg.TaskQueue, changed)
}
