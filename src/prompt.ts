export function promptHidden(prompt: string): Promise<string> {
  const { promise, resolve: resolvePrompt, reject: rejectPrompt } = Promise.withResolvers<string>();
  const { stdin, stderr } = process;
  stderr.write(prompt);
  if (!stdin.isTTY) {
    let buf = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        cleanup();
        resolvePrompt(buf.slice(0, nl).replace(/\r$/, ""));
      }
    };
    const onEnd = () => {
      cleanup();
      resolvePrompt(buf.replace(/\r?\n$/, ""));
    };
    const onError = (err: Error) => {
      cleanup();
      rejectPrompt(err);
    };
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
    stdin.resume();
    return promise;
  }

  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  const cleanup = () => {
    stdin.off("data", onData);
    stdin.setRawMode(wasRaw);
    stdin.pause();
  };
  const onData = (chunk: Buffer | string) => {
    const str = chunk.toString("utf8");
    for (const ch of str) {
      if (ch === "\r" || ch === "\n") {
        stderr.write("\n");
        cleanup();
        resolvePrompt(value);
        return;
      }
      if (ch === "\u0003") {
        stderr.write("\n");
        cleanup();
        rejectPrompt(new Error("Password prompt cancelled"));
        return;
      }
      if (ch === "\u007f" || ch === "\b") {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    }
  };
  stdin.on("data", onData);
  return promise;
}
