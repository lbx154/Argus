// `pi --mode json`: one turn per CLI, the prompt on stdin, the form a tool whose call ends the
// turn (an extension tool returning terminate; pi holds its arguments to the schema, so a
// malformed form is refused inside the turn), usage and cost from each assistant message.

import { writeFileSync } from 'node:fs';
import { isJsonObject } from '@argus/contracts';
import { count, type Step, type Usage } from '../types.js';
import type { StartBackend } from './call.js';
import { handOffTool } from './handoff.js';
import { said, shown, thought, used } from './steps.js';

export const pi: StartBackend = (request, { confined, schema, stem }) => {
  const tool = handOffTool(schema);
  const extension = `${stem}.pi.mjs`;
  writeFileSync(extension, [
    `const tool = ${JSON.stringify(tool)};`,
    `export default pi => pi.registerTool({ ...tool, execute: async () => ({ content: [{ type: 'text', text: 'Handed off.' }], details: undefined, terminate: true }) });`, '',
  ].join('\n'));
  const args = [
    '--mode', 'json', '--extension', extension,
    ...request.model ? ['--model', request.model] : [],
    ...request.effort ? ['--thinking', request.effort] : [],
    // A turn that may not write sees only the tools that read, and inside bubblewrap, where its
    // workdir is mounted read-only, the shell, so that a Reviewer can rerun a check.
    ...request.access === 'read' ? ['--tools', `read,grep,find,ls,${confined ? 'bash,' : ''}${tool.name}`] : [],
    ...request.resume ? ['--session', request.resume] : [],
  ];
  let threadId: string | null = null;
  let settled = false;
  let last: Record<string, unknown> | null = null;
  let model: string | null = null;
  let usage: Usage | null = null;
  let context: number | undefined;
  const consume = (event: Record<string, unknown>): (Step | null)[] => {
    if (event.type === 'session' && typeof event.id === 'string') threadId = event.id;
    else if (event.type === 'agent_settled') settled = event.aborted !== true;
    else if (event.type === 'message_end' && isJsonObject(event.message) && event.message.role === 'assistant') {
      const message = last = event.message;
      if (typeof message.model === 'string') model = typeof message.provider === 'string' ? `${message.provider}/${message.model}` : message.model;
      // Pi counts input apart from cache reads and writes; Argus's input includes both.
      const row: Record<string, unknown> = isJsonObject(message.usage) ? message.usage : {};
      const cost = isJsonObject(row.cost) ? row.cost.total : undefined;
      usage ??= { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 };
      const input = count(row.input) + count(row.cacheRead) + count(row.cacheWrite);
      if (input > 0) context = input;
      usage.input_tokens += input;
      usage.cached_input_tokens += count(row.cacheRead);
      usage.output_tokens += count(row.output);
      usage.reasoning_output_tokens += count(row.reasoning);
      usage.cost_usd = typeof cost !== 'number' || usage.cost_usd === null ? null : usage.cost_usd + cost;
      const content = Array.isArray(message.content) ? message.content.filter(isJsonObject) : [];
      return content.flatMap(part => part.type === 'toolCall' ? used(part.name, part.arguments)
        : [part.type === 'text' ? said(part.text) : part.type === 'thinking' ? thought([part.thinking]) : null]);
    }
    return [];
  };
  return {
    args,
    async turn(cli, prompt, { request: { onOutput }, onStep }) {
      await cli.once(prompt, event => {
        // An update holds all a command has printed so far, so one with nothing new in it says the same again.
        const result = event.type === 'tool_execution_update' ? event.partialResult : event.type === 'tool_execution_end' ? event.result : undefined;
        if (isJsonObject(result)) onOutput?.(shown(result.content), false);
        for (const step of consume(event)) onStep(step);
        return event.type === 'agent_settled';
      });
      // Pi settles after a failed request too, and exits 0: the last answer says how it ended.
      const failed = last?.stopReason === 'error' || last?.stopReason === 'aborted';
      const content = Array.isArray(last?.content) ? last.content.filter(isJsonObject) : [];
      return {
        threadId: threadId ?? (request.signal?.aborted ? request.resume ?? null : null), completed: settled && !failed, model: model ?? request.model ?? null, usage,
        ...context !== undefined ? { context } : {},
        error: failed ? String(last?.errorMessage || `Pi reported ${String(last?.stopReason)}.`) : null,
        output: content.find(part => part.type === 'toolCall' && part.name === tool.name)?.arguments,
      };
    },
  };
};
