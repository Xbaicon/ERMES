import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";

// Uma sessão por processo preserva as transações síncronas dos serviços atuais.
// O worker é o único dono da conexão e serializa comandos na ordem de chamada.
export function openMysql() {
  const { port1, port2 } = new MessageChannel();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL("./worker.js", import.meta.url), {
    workerData: { port: port2, signal }, transferList: [port2], execArgv: [],
  });
  let closed = false;
  function command(method, sql, params = []) {
    if (closed) throw new Error("Conexão MySQL encerrada.");
    const commandTimeout = process.env.ERMES_HOSTED === "vercel" ? 50000 : 90000;
    const deadline = performance.now() + commandTimeout;
    function timeout() {
      closed = true;
      port1.close();
      worker.terminate();
      throw new Error("O MySQL não respondeu. Verifique o resultado antes de repetir a operação.");
    }
    Atomics.store(signal, 0, 0);
    port1.postMessage({ method, sql, params });
    if (Atomics.wait(signal, 0, 0, commandTimeout) === "timed-out") timeout();
    let received = receiveMessageOnPort(port1);
    while (!received) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) timeout();
      // O sinal do Worker pode chegar antes de a mensagem aparecer na porta.
      Atomics.wait(signal, 0, 1, Math.min(remaining, 5));
      received = receiveMessageOnPort(port1);
    }
    const { value, error } = received.message;
    if (error) throw Object.assign(new Error(error.message), error);
    return value;
  }
  try { command("open"); }
  catch (error) { port1.close(); worker.terminate(); throw error; }
  worker.unref();
  port1.unref();
  return {
    exec: sql => command("exec", sql),
    prepare: sql => ({
      get: (...params) => command("get", sql, params),
      all: (...params) => command("all", sql, params),
      run: (...params) => command("run", sql, params),
    }),
    close() {
      if (closed) return;
      try { command("close"); }
      finally { closed = true; port1.close(); worker.terminate(); }
    },
  };
}
