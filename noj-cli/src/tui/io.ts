/** 交互输入输出抽象：真实实现走终端，测试注入 fake。 */
export interface PromptIO {
  write(text: string): void;
  readLine(prompt: string): Promise<string>;
  /** 敏感输入，不回显。 */
  readSecret(prompt: string): Promise<string>;
}

/** 构造真实终端 IO。 */
export function realIO(): PromptIO {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let pending = "";
  return {
    write(text) {
      Deno.stdout.writeSync(encoder.encode(text));
    },
    async readLine(prompt) {
      this.write(prompt);
      for (;;) {
        const idx = pending.indexOf("\n");
        if (idx !== -1) {
          const line = pending.slice(0, idx);
          pending = pending.slice(idx + 1);
          return line.replace(/\r$/, "");
        }
        const buf = new Uint8Array(1024);
        const n = await Deno.stdin.read(buf);
        if (n === null) {
          const line = pending;
          pending = "";
          return line;
        }
        pending += decoder.decode(buf.subarray(0, n));
      }
    },
    async readSecret(prompt) {
      this.write(prompt);
      const wasRaw = Deno.stdin.isTerminal();
      if (!wasRaw) {
        return await this.readLine("");
      }
      Deno.stdin.setRaw(true);
      try {
        const bytes: number[] = [];
        const chunk = new Uint8Array(64);
        while (true) {
          const n = await Deno.stdin.read(chunk);
          if (n === null) break;
          for (let i = 0; i < n; i++) {
            const b = chunk[i]!;
            // Ctrl+C (ETX): 中断输入
            if (b === 0x03) {
              throw new Error("输入已取消");
            }
            // Enter (CR/LF) 或 Ctrl+D (EOT) 结束输入
            if (b === 0x0d || b === 0x0a || b === 0x04) {
              return new TextDecoder().decode(new Uint8Array(bytes));
            }
            // Backspace / DEL：退格删除最后一个 UTF-8 字符（跳过续字节 10xxxxxx）
            if (b === 0x7f || b === 0x08) {
              while (bytes.length > 0) {
                const popped = bytes.pop()!;
                if ((popped & 0xc0) !== 0x80) break;
              }
              continue;
            }
            bytes.push(b);
          }
        }
        return new TextDecoder().decode(new Uint8Array(bytes));
      } finally {
        Deno.stdin.setRaw(false);
        this.write("\n");
      }
    },
  };
}
