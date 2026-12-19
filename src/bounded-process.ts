export interface BoundedProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  signal?: string | null;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

interface BoundedProcessOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  stdin?: string;
  maxOutputBytes?: number;
  isolated?: boolean;
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxOutputBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let retainedBytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = Math.max(0, maxOutputBytes - retainedBytes);
      if (remaining > 0) {
        const chunk = value.byteLength <= remaining ? value : value.slice(0, remaining);
        chunks.push(chunk);
        retainedBytes += chunk.byteLength;
      }
      if (value.byteLength > remaining) truncated = true;
    }
  } finally {
    reader.releaseLock();
  }
  let text = "";
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
  text += decoder.decode();
  return { text, truncated };
}

export async function runBoundedProcess(
  command: string[],
  options: BoundedProcessOptions,
): Promise<BoundedProcessResult> {
  const maxOutputBytes = options.maxOutputBytes ?? 4 * 1024 * 1024;
  const child = (() => {
    try {
      return Bun.spawn(command, {
        cwd: options.cwd,
        stdin: options.stdin === undefined ? "ignore" : "pipe",
        stdout: "pipe", stderr: "pipe", env: options.env,
        detached: options.isolated,
      });
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException)?.code ?? "spawn_failed";
      throw new Error(`子进程启动失败 ${code}，时限 ${options.timeoutMs}ms`, { cause });
    }
  })();
  if (options.stdin !== undefined) {
    const stdin = child.stdin;
    if (!stdin) throw new Error("bounded process stdin is unavailable");
    stdin.write(options.stdin);
    stdin.end();
  }
  let timedOut = false;
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  function terminate(signal: NodeJS.Signals) {
    if (options.isolated && process.platform !== "win32") {
      // Only address the private group created for this invocation. The last
      // descendant can hold a pipe open after its immediate parent has exited.
      try { process.kill(-child.pid, signal); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH") console.error(`子进程组终止失败 signal=${signal} code=${code}`);
        if (child.exitCode === null) child.kill(signal);
      }
    } else if (child.exitCode === null) child.kill(signal);
  }
  const timer = setTimeout(() => {
    timedOut = true;
    terminate("SIGTERM");
    forceStop = setTimeout(() => terminate("SIGKILL"), 1000);
  }, options.timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBounded(child.stdout, maxOutputBytes),
      readBounded(child.stderr, maxOutputBytes),
      child.exited,
    ]);
    return {
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: timedOut ? 124 : exitCode,
      signal: child.signalCode ?? null,
      timedOut,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
  } finally {
    clearTimeout(timer);
    if (forceStop) clearTimeout(forceStop);
  }
}
