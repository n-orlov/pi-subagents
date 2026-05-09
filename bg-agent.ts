/**
 * Background Agent Extension
 *
 * Fire-and-forget subagent execution. Spawns a pi process in the background
 * and notifies the main session when it completes via an injected message.
 *
 * All subagent output (JSON event stream) is captured to a log file that
 * the parent session can read for full context.
 *
 * The LLM can:
 *   - Launch background tasks with `bg_agent`
 *   - Check status of running/completed tasks with `bg_status`
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@mariozechner/pi-ai";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Text } from "@mariozechner/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.js";

// Persistent log directory — survives across tasks, cleaned on session shutdown
const LOG_DIR = path.join(os.tmpdir(), `pi-bg-agents-${process.pid}`);

interface BgTask {
	id: string;
	agent: string;
	task: string;
	cwd: string;
	status: "running" | "completed" | "failed";
	startedAt: number;
	completedAt?: number;
	exitCode?: number;
	output?: string;
	error?: string;
	proc?: ChildProcess;
	logFile: string;
	messages: Message[];
	usage: { input: number; output: number; cost: number; turns: number };
}

let taskCounter = 0;
const tasks = new Map<string, BgTask>();
let ui: any = null;

function generateId(): string {
	return `bg-${++taskCounter}-${Date.now().toString(36)}`;
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

function ensureLogDir() {
	if (!fs.existsSync(LOG_DIR)) {
		fs.mkdirSync(LOG_DIR, { recursive: true });
	}
}

function updateStatusBar() {
	if (!ui) return;
	const running = Array.from(tasks.values()).filter((t) => t.status === "running").length;
	if (running === 0) {
		ui.setStatus("bg-agents", undefined);
	} else {
		const theme = ui.theme;
		const icon = theme.fg("warning", "⏳");
		const text = theme.fg("dim", ` ${running} bg task${running > 1 ? "s" : ""}`);
		ui.setStatus("bg-agents", icon + text);
	}
}

export default function (pi: ExtensionAPI) {
	ensureLogDir();

	pi.on("session_start", async (_event, ctx) => {
		ui = ctx.ui;
		updateStatusBar();
	});

	// Clean up on session shutdown
	pi.on("session_shutdown", async () => {
		for (const [_id, task] of tasks) {
			if (task.status === "running" && task.proc && !task.proc.killed) {
				task.proc.kill("SIGTERM");
			}
		}
		// Clean up log dir
		try {
			fs.rmSync(LOG_DIR, { recursive: true, force: true });
		} catch { /* best effort */ }
	});

	pi.registerTool({
		name: "bg_agent",
		label: "Background Agent",
		description: [
			"Launch a subagent task in the background. Returns immediately with a task ID and log file path.",
			"When the background task completes, a notification message is injected into the conversation.",
			"The full agent log (JSON events + readable summary) is written to a file accessible via `read`.",
			"Use bg_status to check progress of running tasks.",
		].join(" "),
		promptSnippet: "Launch background subagent tasks that notify on completion, with full logs captured to file",
		promptGuidelines: [
			"Use bg_agent instead of subagent when the task is independent and you don't need its output immediately to continue your current work.",
			"After launching with bg_agent, continue working on other things — a notification will appear when the background task finishes.",
			"When a bg_agent task completes, use the `read` tool on the logFile path to see the full execution trace if you need details.",
		],
		parameters: Type.Object({
			agent: Type.String({ description: "Name of the agent to invoke" }),
			task: Type.String({ description: "Task to delegate" }),
			cwd: Type.Optional(Type.String({ description: "Working directory (defaults to current)" })),
			agentScope: Type.Optional(
				Type.String({ description: 'Agent scope: "user", "project", or "both". Default: "user"' }),
			),
			notify: Type.Optional(
				Type.Boolean({
					description: "Whether to inject a message when done (default: true). Set false for silent completion.",
					default: true,
				}),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const agentScope = (params.agentScope as AgentScope) ?? "user";
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const agent = agents.find((a) => a.name === params.agent);

			if (!agent) {
				const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
				throw new Error(`Unknown agent: "${params.agent}". Available: ${available}`);
			}

			const taskId = generateId();
			const taskCwd = params.cwd ?? ctx.cwd;
			const shouldNotify = params.notify !== false;

			// Create log file
			ensureLogDir();
			const logFile = path.join(LOG_DIR, `${taskId}.md`);
			const logStream = fs.createWriteStream(logFile, { flags: "w", encoding: "utf-8" });

			// Write log header
			logStream.write(`# Background Agent Log: ${taskId}\n\n`);
			logStream.write(`- **Agent:** ${params.agent}\n`);
			logStream.write(`- **Task:** ${params.task}\n`);
			logStream.write(`- **CWD:** ${taskCwd}\n`);
			logStream.write(`- **Started:** ${new Date().toISOString()}\n`);
			logStream.write(`- **Model:** ${agent.model || "(default)"}\n`);
			logStream.write(`\n---\n\n`);

			const bgTask: BgTask = {
				id: taskId,
				agent: params.agent,
				task: params.task,
				cwd: taskCwd,
				status: "running",
				startedAt: Date.now(),
				logFile,
				messages: [],
				usage: { input: 0, output: 0, cost: 0, turns: 0 },
			};

			// Build pi args
			const args: string[] = ["--mode", "json", "-p", "--no-session"];
			if (agent.model) args.push("--model", agent.model);
			if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

			let tmpPromptDir: string | null = null;
			let tmpPromptPath: string | null = null;

			if (agent.systemPrompt.trim()) {
				tmpPromptDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-bg-agent-"));
				const safeName = agent.name.replace(/[^\w.-]+/g, "_");
				tmpPromptPath = path.join(tmpPromptDir, `prompt-${safeName}.md`);
				await fs.promises.writeFile(tmpPromptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
				args.push("--append-system-prompt", tmpPromptPath);
			}

			args.push(`Task: ${params.task}`);

			// Spawn process — DO NOT AWAIT
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: taskCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				detached: false,
			});

			bgTask.proc = proc;
			tasks.set(taskId, bgTask);
			if (!ui && ctx.hasUI) ui = ctx.ui;
			updateStatusBar();

			let buffer = "";
			let stderr = "";
			let turnCount = 0;

			proc.stdout!.on("data", (data: Buffer) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const event = JSON.parse(line);

						if (event.type === "message_end" && event.message) {
							const msg = event.message as Message;
							bgTask.messages.push(msg);

							if (msg.role === "assistant") {
								bgTask.usage.turns++;
								turnCount++;
								const usage = msg.usage;
								if (usage) {
									bgTask.usage.input += usage.input || 0;
									bgTask.usage.output += usage.output || 0;
									bgTask.usage.cost += usage.cost?.total || 0;
								}

								// Write assistant text to log
								for (const part of msg.content) {
									if (part.type === "text" && part.text.trim()) {
										logStream.write(`## Turn ${turnCount} — Assistant\n\n`);
										logStream.write(part.text.trim() + "\n\n");
									}
									if (part.type === "toolCall") {
										logStream.write(`### Tool Call: \`${part.name}\`\n\n`);
										logStream.write("```json\n");
										logStream.write(JSON.stringify(part.arguments, null, 2) + "\n");
										logStream.write("```\n\n");
									}
								}
							}
						}

						if (event.type === "tool_result_end" && event.message) {
							const msg = event.message as Message;
							bgTask.messages.push(msg);

							// Write tool result to log
							if (msg.role === "toolResult") {
								const toolName = (msg as any).toolName || "unknown";
								const content = msg.content;
								logStream.write(`### Tool Result: \`${toolName}\`\n\n`);
								if (Array.isArray(content)) {
									for (const c of content) {
										if (c.type === "text") {
											// Truncate very long tool results in the log
											const text = c.text.length > 2000
												? c.text.slice(0, 2000) + "\n... (truncated)"
												: c.text;
											logStream.write("```\n" + text + "\n```\n\n");
										}
									}
								} else if (typeof content === "string") {
									const text = content.length > 2000
										? content.slice(0, 2000) + "\n... (truncated)"
										: content;
									logStream.write("```\n" + text + "\n```\n\n");
								}
							}
						}
					} catch {
						/* skip malformed lines */
					}
				}
			});

			proc.stderr!.on("data", (data: Buffer) => {
				stderr += data.toString();
			});

			proc.on("close", (code) => {
				// Process any remaining buffer
				if (buffer.trim()) {
					try {
						const event = JSON.parse(buffer);
						if (event.type === "message_end" && event.message) {
							bgTask.messages.push(event.message as Message);
						}
					} catch { /* ignore */ }
				}

				bgTask.status = code === 0 ? "completed" : "failed";
				updateStatusBar();
				bgTask.exitCode = code ?? 1;
				bgTask.completedAt = Date.now();
				bgTask.output = getFinalOutput(bgTask.messages);
				bgTask.error = stderr || undefined;
				bgTask.proc = undefined;

				// Write footer to log
				const elapsed = ((bgTask.completedAt - bgTask.startedAt) / 1000).toFixed(1);
				logStream.write(`\n---\n\n`);
				logStream.write(`## Summary\n\n`);
				logStream.write(`- **Status:** ${bgTask.status}\n`);
				logStream.write(`- **Exit code:** ${bgTask.exitCode}\n`);
				logStream.write(`- **Duration:** ${elapsed}s\n`);
				logStream.write(`- **Turns:** ${bgTask.usage.turns}\n`);
				logStream.write(`- **Tokens:** ↑${bgTask.usage.input} ↓${bgTask.usage.output}\n`);
				logStream.write(`- **Cost:** $${bgTask.usage.cost.toFixed(4)}\n`);
				if (bgTask.error) {
					logStream.write(`\n### Stderr\n\n\`\`\`\n${bgTask.error.slice(0, 1000)}\n\`\`\`\n`);
				}
				logStream.end();

				// Cleanup temp files
				if (tmpPromptPath) try { fs.unlinkSync(tmpPromptPath); } catch { /* */ }
				if (tmpPromptDir) try { fs.rmdirSync(tmpPromptDir); } catch { /* */ }

				// Notify main session
				if (shouldNotify) {
					const icon = bgTask.status === "completed" ? "✅" : "❌";
					const outputPreview = bgTask.output
						? bgTask.output.length > 500
							? bgTask.output.slice(0, 500) + "..."
							: bgTask.output
						: "(no output)";

					pi.sendMessage(
						{
							customType: "bg-agent-done",
							content: [
								`${icon} Background task **${taskId}** (agent: \`${bgTask.agent}\`) ${bgTask.status} in ${elapsed}s.`,
								``,
								`**Task:** ${bgTask.task}`,
								`**Log:** \`${bgTask.logFile}\``,
								``,
								`**Output:**`,
								outputPreview,
								bgTask.status === "failed" && bgTask.error
									? `\n**Error:** ${bgTask.error.slice(0, 200)}`
									: "",
							]
								.filter(Boolean)
								.join("\n"),
							display: true,
						},
						{ deliverAs: "steer", triggerTurn: true },
					);
				}
			});

			proc.on("error", (err) => {
				bgTask.status = "failed";
				bgTask.completedAt = Date.now();
				bgTask.error = err.message;
				bgTask.proc = undefined;
				updateStatusBar();
				logStream.write(`\n---\n\n## Error\n\nFailed to start: ${err.message}\n`);
				logStream.end();

				if (shouldNotify) {
					pi.sendMessage(
						{
							customType: "bg-agent-done",
							content: `❌ Background task **${taskId}** (agent: \`${bgTask.agent}\`) failed to start: ${err.message}\n\n**Log:** \`${bgTask.logFile}\``,
							display: true,
						},
						{ deliverAs: "steer", triggerTurn: true },
					);
				}
			});

			// Return immediately
			return {
				content: [
					{
						type: "text",
						text: [
							`Background task launched: ${taskId}`,
							`Agent: ${params.agent}`,
							`Task: ${params.task}`,
							`Log: ${logFile}`,
							``,
							`You will be notified when it completes. Continue with other work.`,
							`Use \`read\` on the log file to check progress or full results.`,
						].join("\n"),
					},
				],
				details: { taskId, agent: params.agent, task: params.task, logFile },
			};
		},

		renderCall(args, theme, _context) {
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text = theme.fg("toolTitle", theme.bold("bg_agent ")) + theme.fg("accent", agentName);
			text += ` ${theme.fg("dim", "→ background")}`;
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as { taskId: string; agent: string; logFile: string } | undefined;
			if (!details) {
				const t = result.content[0];
				return new Text(t?.type === "text" ? t.text : "", 0, 0);
			}
			let text =
				theme.fg("success", "⚡") +
				" " +
				theme.fg("accent", details.taskId) +
				theme.fg("muted", ` (${details.agent}) launched in background`);
			text += `\n  ${theme.fg("dim", details.logFile)}`;
			return new Text(text, 0, 0);
		},
	});

	// Status tool
	pi.registerTool({
		name: "bg_status",
		label: "Background Status",
		description: "Check status of background agent tasks. Returns all tasks or a specific one by ID. Includes log file paths for detailed inspection.",
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: "Specific task ID to check. Omit for all tasks." })),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			if (params.taskId) {
				const task = tasks.get(params.taskId);
				if (!task) {
					return {
						content: [{ type: "text", text: `No task found with ID: ${params.taskId}` }],
						details: { tasks: [] },
					};
				}
				const elapsed = ((task.completedAt ?? Date.now()) - task.startedAt) / 1000;
				return {
					content: [
						{
							type: "text",
							text: [
								`Task: ${task.id}`,
								`Agent: ${task.agent}`,
								`Status: ${task.status}`,
								`Elapsed: ${elapsed.toFixed(1)}s`,
								`Turns: ${task.usage.turns}`,
								`Log: ${task.logFile}`,
								task.output ? `Output: ${task.output}` : "",
								task.error ? `Error: ${task.error.slice(0, 200)}` : "",
							]
								.filter(Boolean)
								.join("\n"),
						},
					],
					details: { tasks: [{ ...task, proc: undefined }] },
				};
			}

			const allTasks = Array.from(tasks.values());
			if (allTasks.length === 0) {
				return {
					content: [{ type: "text", text: "No background tasks." }],
					details: { tasks: [] },
				};
			}

			const summary = allTasks.map((t) => {
				const elapsed = ((t.completedAt ?? Date.now()) - t.startedAt) / 1000;
				const icon = t.status === "running" ? "⏳" : t.status === "completed" ? "✅" : "❌";
				return `${icon} ${t.id} [${t.agent}] ${t.status} (${elapsed.toFixed(1)}s)\n   Log: ${t.logFile}`;
			});

			return {
				content: [{ type: "text", text: summary.join("\n") }],
				details: { tasks: allTasks.map((t) => ({ ...t, proc: undefined })) },
			};
		},

		renderResult(result, _options, theme, _context) {
			const t = result.content[0];
			return new Text(t?.type === "text" ? theme.fg("muted", t.text) : "", 0, 0);
		},
	});

	// Render completion notifications
	pi.registerMessageRenderer("bg-agent-done", (message, _options, theme) => {
		return new Text(theme.fg("accent", "🔔 ") + (message.content as string), 0, 0);
	});
}
