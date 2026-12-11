// Pirex's own documents inside the Pi Durable stores.
import { defineDoc } from "@earendil-works/pi-durable";

/** Parent store, root conversation: the run's identity and every child it spawned, keyed by child ID. */
export const ParentDoc = defineDoc({
	kind: "pirex.parent",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ runId: null, agentId: null, workspace: null, task: null, rexSessionId: null, children: {} }),
	checkpointWhen: () => true,
});

/** Child store, root conversation: who this child is, what it was asked, on which model, and for whom. */
export const ChildDoc = defineDoc({
	kind: "pirex.child",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ childId: null }),
	checkpointWhen: () => true,
});
