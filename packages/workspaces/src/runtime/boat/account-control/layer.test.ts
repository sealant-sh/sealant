import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import type { BoatAccountProvider } from "../accounts.js";
import { HttpBoatApi } from "../api.js";
import { BoatSecret, type BoatResult } from "../config.js";
import { BoatControlMaterial } from "../control-material/service.js";
import { BoatAllocationProvider } from "../provider.js";
import { accountControls } from "./layer.js";

const must = <T>(result: BoatResult<T>): T => {
  if (!result.ok) throw result.error;
  return result.value;
};

const accountOf = (accountId: string, deploymentId: string): BoatAccountProvider => ({
  accountId,
  deploymentId,
  builderOwner: undefined,
  api: must(
    HttpBoatApi.create({
      credential: must(BoatSecret.parse(`boat_${accountId}_0123456789`)),
    }),
  ),
});

const accounts = new Map([
  ["account-a", accountOf("account-a", "deployment-a")],
  ["account-b", accountOf("account-b", "deployment-b")],
]);

/**
 * One value for every account, as production's material layer is: each build reads the provider
 * it was given and reports it back through the material's URL.
 */
const builtFor: Array<BoatAllocationProvider["Service"]> = [];
const material: Layer.Layer<BoatControlMaterial, never, BoatAllocationProvider> = Layer.effect(
  BoatControlMaterial,
  Effect.map(BoatAllocationProvider, (provider) => {
    builtFor.push(provider);
    const opened = () =>
      Effect.succeed({
        url: `wss://${provider.deploymentId}.boat.test/control`,
        auth: { bearerToken: provider.accountId ?? "env" },
        headers: {},
      });
    return BoatControlMaterial.of({
      connectMaterial: opened,
      drainMaterial: opened,
    });
  }),
);

describe("Boat account controls", () => {
  it("builds each account its own control while another account's is resident", async () => {
    builtFor.length = 0;
    const program = Effect.gen(function* () {
      const controlOf = yield* accountControls({
        providerOf: (accountId) =>
          Effect.succeed(accountId === null ? undefined : accounts.get(accountId)),
        material,
        idleTimeToLive: "1 minute",
      });
      // Account A's control stays held in this scope while account B is looked up.
      const a = yield* controlOf("account-a");
      const b = yield* controlOf("account-b");
      return {
        a: a === undefined ? undefined : yield* a.connectMaterial("run-a", "bx_a"),
        b: b === undefined ? undefined : yield* b.connectMaterial("run-b", "bx_b"),
        same: a === b,
      };
    });
    const { a, b, same } = await Effect.runPromise(Effect.scoped(program));
    expect(same).toBe(false);
    expect(a?.url).toBe("wss://deployment-a.boat.test/control");
    expect(b?.url).toBe("wss://deployment-b.boat.test/control");
    expect(b?.auth).toEqual({ bearerToken: "account-b" });
    expect(builtFor.map((provider) => provider.deploymentId)).toEqual([
      "deployment-a",
      "deployment-b",
    ]);
    // Each account's control is built over its own Boat client.
    expect(builtFor[0]?.api).toBe(accounts.get("account-a")?.api);
    expect(builtFor[1]?.api).toBe(accounts.get("account-b")?.api);
  });

  it("reuses a resident account's control, and has none for an unknown account", async () => {
    builtFor.length = 0;
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const controlOf = yield* accountControls({
            providerOf: (accountId) =>
              Effect.succeed(accountId === null ? undefined : accounts.get(accountId)),
            material,
            idleTimeToLive: "1 minute",
          });
          const first = yield* controlOf("account-a");
          const again = yield* controlOf("account-a");
          const unknown = yield* controlOf("account-gone");
          return { reused: first === again, unknown };
        }),
      ),
    );
    expect(result).toEqual({ reused: true, unknown: undefined });
    expect(builtFor).toHaveLength(1);
  });
});
