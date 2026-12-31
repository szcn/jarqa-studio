/** For the scripts that take an administrator's key: a question whose answer is typed without echo. */
export function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const input = process.stdin;
    if (!input.isTTY) return resolve('');
    process.stderr.write(question);
    input.setRawMode(true);
    input.resume();
    let typed = '';
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n' || char === '\x04') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stderr.write('\n');
          return resolve(typed.trim());
        }
        if (char === '\x03') process.exit(130);
        if (char === '\x7f') typed = typed.slice(0, -1);
        else typed += char;
      }
    };
    input.on('data', onData);
  });
}
