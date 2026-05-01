/**
 * Pi Subagents Extension
 *
 * Unified subagent framework providing:
 *   - `subagent` tool: synchronous delegation (single, parallel, chain modes)
 *   - `bg_agent` tool: async fire-and-forget with completion notifications
 *   - `bg_status` tool: check background task progress
 *
 * All executions are logged to readable Markdown files for full traceability.
 *
 * Install: place in ~/.pi/agent/extensions/pi-subagents/
 * Or: pi install git:github.com/n-orlov/pi-subagents
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import registerSubagent from "./subagent.js";
import registerBgAgent from "./bg-agent.js";

export default function (pi: ExtensionAPI) {
	registerSubagent(pi);
	registerBgAgent(pi);
}
