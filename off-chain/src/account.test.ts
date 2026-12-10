import { deserializeAddress } from "@meshsdk/core";
import { expect, it } from "vitest";

import { configWarnings } from "./account.js";
import type { PolicyConfig } from "./data.js";
import { ADDRESSES, fixtureConfig } from "./testing/fixture.js";

const HOT_KEY = deserializeAddress(ADDRESSES.vendor).pubKeyHash;
const OTHER_KEY = "f0".repeat(28);

function withMargin(config: PolicyConfig, startMargin: number): PolicyConfig {
  return { ...config, payroll: { ...config.payroll, startMargin } };
}

it("configWarnings flags the hot key in payees, funders or employees, the fee address in payees, and a start margin under a minute", () => {
  const config = fixtureConfig();
  expect(configWarnings(config, OTHER_KEY, ADDRESSES.fee)).toEqual([]);

  const [payee, funder, employee, feePayee] = [
    configWarnings(config, HOT_KEY),
    configWarnings({ ...config, funders: [OTHER_KEY] }, OTHER_KEY),
    configWarnings(
      { ...config, payroll: { ...config.payroll, employees: [{ kind: "key", hash: OTHER_KEY }] } },
      OTHER_KEY,
    ),
    configWarnings(config, OTHER_KEY, ADDRESSES.contractor),
  ];
  expect(payee).toEqual([expect.stringMatching(/hot key .* payees/)]);
  expect(funder).toEqual([expect.stringMatching(/hot key .* funders/)]);
  expect(employee).toEqual([expect.stringMatching(/hot key .* employees/)]);
  expect(feePayee).toEqual([expect.stringMatching(/fee address .* payees/)]);

  expect(configWarnings(withMargin(config, 59_999), OTHER_KEY)).toEqual([
    expect.stringMatching(/start margin of 59999 ms/),
  ]);
  expect(configWarnings(withMargin(config, 999), OTHER_KEY)).toEqual([
    expect.stringMatching(/start margin of 999 ms .* every payroll payment fails/),
  ]);
  expect(configWarnings(withMargin(config, 60_000), OTHER_KEY)).toEqual([]);

  const noEmployees = { ...config, payroll: { ...config.payroll, employees: [], startMargin: 0 } };
  expect(configWarnings(noEmployees, OTHER_KEY)).toEqual([]);
});
