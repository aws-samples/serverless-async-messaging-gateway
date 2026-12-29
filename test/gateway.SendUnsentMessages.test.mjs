/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

// Unit tests of the replay handler. The SDK clients are mocked on their
// prototypes, so no AWS call leaves the machine and no credentials are read.

import * as assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { Logger } from "@aws-lambda-powertools/logger";
import {
  BatchWriteItemCommand,
  DynamoDBClient,
  QueryCommand,
} from "@aws-sdk/client-dynamodb";
import { SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";

const MESSAGES_TABLE = "Messages";

// The handler reads its settings when the module loads.
process.env.MESSAGES_TABLE = MESSAGES_TABLE;
process.env.MESSAGES_QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/Messages.fifo";
process.env.POWERTOOLS_LOG_LEVEL = "SILENT";
process.env.AWS_REGION ??= "us-east-1";

const { handler } = await import("../lib/gateway.SendUnsentMessages.mjs");

const SEQUENCE_NUMBER = "100";

// One Connections stream record for user-1.
const streamEvent = {
  Records: [
    {
      dynamodb: {
        Keys: { userId: { S: "user-1" } },
        SequenceNumber: SEQUENCE_NUMBER,
      },
    },
  ],
};

// One query page of 2 stored messages for user-1, oldest first.
const storedMessages = [
  { userId: { S: "user-1" }, timestamp: { N: "1000" }, message: { S: "first" } },
  { userId: { S: "user-1" }, timestamp: { N: "2000" }, message: { S: "second" } },
];

/**
 * Builds the DeleteRequest of a stored message.
 *
 * @param {any} item the stored message.
 * @returns {any} the DeleteRequest item.
 */
function deleteRequestOf(item) {
  return { DeleteRequest: { Key: { userId: item.userId, timestamp: item.timestamp } } };
}

/**
 * Mocks DynamoDB: the query returns the stored messages, and each
 * BatchWriteItem call returns the next entry of the given responses.
 *
 * @param {any[]} deleteResponses the BatchWriteItem responses, in call order.
 * @returns {{ deleteInputs: any[] }} the RequestItems of each delete call.
 */
function mockDynamoDB(deleteResponses) {
  const deleteInputs = [];
  mock.method(DynamoDBClient.prototype, "send", async (command) => {
    if (command instanceof QueryCommand) {
      return { Count: storedMessages.length, Items: storedMessages };
    }
    if (command instanceof BatchWriteItemCommand) {
      deleteInputs.push(command.input.RequestItems[MESSAGES_TABLE]);
      return deleteResponses[deleteInputs.length - 1] ?? {};
    }
    throw new Error(`Unexpected DynamoDB command: ${command.constructor.name}`);
  });
  return { deleteInputs };
}

/**
 * Mocks SQS: SendMessageBatch returns the given response.
 *
 * @param {any} sendResponse the SendMessageBatch response.
 * @returns {{ sentEntries: any[] }} the entries of each send call.
 */
function mockSQS(sendResponse) {
  const sentEntries = [];
  mock.method(SQSClient.prototype, "send", async (command) => {
    if (command instanceof SendMessageBatchCommand) {
      sentEntries.push(command.input.Entries);
      return sendResponse;
    }
    throw new Error(`Unexpected SQS command: ${command.constructor.name}`);
  });
  return { sentEntries };
}

/**
 * Runs the handler, firing the mocked timers until it settles, so the backoff
 * waits do not slow the test.
 *
 * @param {any} event the stream event.
 * @returns {Promise<any>} the handler response.
 */
async function runHandler(event) {
  let settled = false;
  const result = handler(event).finally(() => {
    settled = true;
  });
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.runAll();
  }
  return result;
}

const allSent = { Successful: [{ Id: "0" }, { Id: "1" }], Failed: [] };
const unprocessedSecond = {
  UnprocessedItems: { [MESSAGES_TABLE]: [deleteRequestOf(storedMessages[1])] },
};

let warnings;

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
  warnings = mock.method(Logger.prototype, "warn", () => {});
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test("replays the stored messages and deletes them", async () => {
  const { sentEntries } = mockSQS(allSent);
  const { deleteInputs } = mockDynamoDB([{}]);

  const response = await runHandler(streamEvent);

  assert.deepEqual(response, { batchItemFailures: [] });
  assert.equal(sentEntries.length, 1);
  assert.deepEqual(
    sentEntries[0].map((entry) => JSON.parse(entry.MessageBody)),
    [
      { userId: "user-1", timestamp: 1000, message: "first" },
      { userId: "user-1", timestamp: 2000, message: "second" },
    ],
  );
  assert.deepEqual(deleteInputs, [storedMessages.map(deleteRequestOf)]);
  assert.equal(warnings.mock.callCount(), 0);
});

test("retries only the unprocessed deletes until they succeed", async () => {
  mockSQS(allSent);
  const { deleteInputs } = mockDynamoDB([unprocessedSecond, {}]);

  const response = await runHandler(streamEvent);

  assert.deepEqual(response, { batchItemFailures: [] });
  assert.deepEqual(deleteInputs, [
    storedMessages.map(deleteRequestOf),
    [deleteRequestOf(storedMessages[1])],
  ]);
  assert.equal(warnings.mock.callCount(), 0);
});

test("logs the deletes still unprocessed after 3 retries and reports no failure", async () => {
  mockSQS(allSent);
  const { deleteInputs } = mockDynamoDB([
    unprocessedSecond,
    unprocessedSecond,
    unprocessedSecond,
    unprocessedSecond,
  ]);

  const response = await runHandler(streamEvent);

  assert.deepEqual(response, { batchItemFailures: [] });
  assert.equal(deleteInputs.length, 4);
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(warnings.mock.calls[0].arguments[1], {
    unprocessedKeys: [{ userId: "user-1", timestamp: "2000" }],
  });
});

test("a failed send reports the record as a batch item failure", async () => {
  mockSQS({ Successful: [{ Id: "0" }], Failed: [{ Id: "1" }] });
  const { deleteInputs } = mockDynamoDB([{}]);

  const response = await runHandler(streamEvent);

  assert.deepEqual(response, {
    batchItemFailures: [{ itemIdentifier: SEQUENCE_NUMBER }],
  });
  // The message that was sent is deleted before the failure is reported.
  assert.deepEqual(deleteInputs, [[deleteRequestOf(storedMessages[0])]]);
});
