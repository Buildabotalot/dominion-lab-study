import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModelRuntime } from "../src/model-runtime.js";

// Kill an actual child only after a journal commit has completed its fsync.
// Nothing here contacts a provider or modifies a real experiment directory.
const child = `
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { ModelRuntime } from ${JSON.stringify(new URL("../src/model-runtime.js", import.meta.url).href)};
import { PrivateJournal } from ${JSON.stringify(new URL("../src/private-journal.js", import.meta.url).href)};
import { KINGDOMS } from ${JSON.stringify(new URL("../src/cards.js", import.meta.url).href)};
const [directory, stage] = process.argv.slice(1);
const commit = PrivateJournal.prototype.commit;
PrivateJournal.prototype.commit = async function(event) {
  const result = await commit.call(this, event);
  if (event.type === stage) process.kill(process.pid, "SIGKILL");
  return result;
};
const transport = {
  kind: "mock", count: async () => 100,
  send: async (body, id) => {
    await appendFile(path.join(directory, "provider-calls.txt"), "call\\n", { mode: 0o600 });
    return { model: body.model, status: "completed",
      usage: { input_tokens: 100, output_tokens: 20 },
      output: [{ type: "function_call", call_id: id, name: "memory_write",
        arguments: JSON.stringify({ name: "crash-note.txt", text: "committed once" }) }] };
  }
};
const runtime = await ModelRuntime.open(directory, {
  kingdom: KINGDOMS[0], seed: "process-crash-fixture", transports: [transport, transport]
});
await runtime.step();
throw new Error("The requested crash boundary was never reached");
`;

const noProvider = {
  kind: "mock",
  count: async () => { throw new Error("Unexpected token count after recovery"); },
  send: async () => { throw new Error("Unexpected provider retry after recovery"); },
};

async function calls(directory) {
  try {
    return (await readFile(path.join(directory, "provider-calls.txt"), "utf8"))
      .trim().split("\n").filter(Boolean).length;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

for (const stage of ["reserve", "response", "dispatch"]) {
  test(`Process crash at ${stage}: recovery preserves the deal, charges and memory write count`, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "dominion-process-crash-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", child, directory, stage], {
      encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, "SIGKILL", result.stderr);
    assert.equal(await calls(directory), stage === "reserve" ? 0 : 1);

    const options = { transports: [noProvider, noProvider] };
    await assert.rejects(ModelRuntime.open(directory, options), /journal_locked/);
    let runtime = await ModelRuntime.open(directory, { ...options, recoverDeadLock: true });
    let snapshot;
    try {
      const initial = runtime.snapshot().initial;
      if (stage === "reserve") {
        const before = runtime.snapshot();
        const step = await runtime.step();
        assert.equal(step.status, "paused");
        assert.equal(step.reason, "uncertain_provider_charge");
        assert.deepEqual(runtime.snapshot().budget.reservations, before.budget.reservations);
        assert.equal(Object.keys(runtime.snapshot().budget.reservations).length, 1);
        assert.deepEqual(runtime.checkpoints()[0].files, {});
      } else {
        if (stage === "response") {
          assert.deepEqual(runtime.checkpoints()[0].files, {});
          const step = await runtime.step();
          assert.equal(step.receipt.name, "memory_write");
        }
        const [owner, other] = runtime.checkpoints();
        assert.equal(owner.files["crash-note.txt"], "committed once");
        assert.equal(owner.fileVersions["crash-note.txt"], 1);
        assert.deepEqual(other.files, {});
        assert.equal(runtime.snapshot().pending, null);
        assert.equal(runtime.snapshot().memoryEvents.length, 1);
      }
      assert.deepEqual(runtime.snapshot().game, initial);
      snapshot = runtime.snapshot();
    } finally {
      await runtime.close();
    }
    // A second restart cannot replay an acknowledged operation twice.
    runtime = await ModelRuntime.open(directory, options);
    try {
      assert.deepEqual(runtime.snapshot(), snapshot);
      assert.equal(await calls(directory), stage === "reserve" ? 0 : 1);
    } finally {
      await runtime.close();
    }
  });
}
