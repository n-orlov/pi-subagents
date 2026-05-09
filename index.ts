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
import { discoverAgents } from "./agents.js";
import registerSubagent from "./subagent.js";
import registerBgAgent from "./bg-agent.js";

export default function (pi: ExtensionAPI) {
	registerSubagent(pi);
	registerBgAgent(pi);

	// Inject available agent names into system prompt so the LLM doesn't guess
	pi.on("before_agent_start", async (_event, ctx) => {
		const { agents } = discoverAgents(ctx.cwd, "both");
		if (agents.length === 0) return;

		const listing = agents
			.map((a) => `- ${a.name} (${a.source}): ${a.description}`)
			.join("\n");

		return {
			systemPrompt:
				_event.systemPrompt +
				`\n\nAvailable subagents (for \`subagent\` and \`bg_agent\` tools):\n${listing}\n`,
		};
	});
}
