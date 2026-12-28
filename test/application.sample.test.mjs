/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

// Unit tests of the sample Lambda's recipient logic. fetch is mocked, and the
// SigV4 signer reads fake credentials from the environment, so no request
// leaves the machine.

import * as assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

// The handler reads its settings when the module loads.
process.env.MESSAGE_API = "https://example.execute-api.us-east-1.amazonaws.com/prod/message";
process.env.POWERTOOLS_LOG_LEVEL = "SILENT";
process.env.AWS_REGION ??= "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "AKIDEXAMPLE";
process.env.AWS_SECRET_ACCESS_KEY = "fake-secret-for-tests";
delete process.env.AWS_SESSION_TOKEN;
// A profile would win over the fake keys and read the developer's own credentials.
delete process.env.AWS_PROFILE;

const { handler } = await import("../lib/application.sample.mjs");

let fetchMock;

beforeEach(() => {
  fetchMock = mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
});

afterEach(() => {
  mock.restoreAll();
});

/**
 * Builds the event the Process integration request template sends.
 *
 * @param {any} body the request body the caller sent.
 * @param {string | undefined} callerId the caller's sub claim, as the template sets it.
 * @returns {any} the invocation event.
 */
function processEvent(body, callerId) {
  const event = { body: JSON.stringify(body) };
  if (callerId !== undefined) event.callerId = callerId;
  return event;
}

/** The body of the request the handler sent to the Message API. */
function sentBody() {
  assert.equal(fetchMock.mock.callCount(), 1);
  const [, request] = fetchMock.mock.calls[0].arguments;
  return JSON.parse(request.body);
}

test("sends the message to the userId in the body when it is set", async () => {
  const response = await handler(
    processEvent({ message: "hello", wait: 0, userId: "other-user" }, "caller-sub"),
  );

  assert.equal(response.statusCode, 200);
  assert.deepEqual(sentBody(), { userId: "other-user", message: "hello" });
});

test("sends the message to the caller when the body has no userId", async () => {
  const response = await handler(processEvent({ message: "hello", wait: 0 }, "caller-sub"));

  assert.equal(response.statusCode, 200);
  assert.deepEqual(sentBody(), { userId: "caller-sub", message: "hello" });
});

test("no recipient (no userId and an empty callerId) is rejected and nothing is sent", async () => {
  const response = await handler(processEvent({ message: "hello", wait: 0 }, ""));

  assert.equal(response.statusCode, 400);
  assert.equal(fetchMock.mock.callCount(), 0);
});
