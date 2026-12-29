/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";

import { ServerlessAsyncMessagingGatewayStack } from "../lib/serverless-async-messaging-gateway-stack";

// The compiled test runs from test/, so the project root is one level up.
const ROOT_DIR = path.join(__dirname, "..");

/**
 * Reads a JSON file from the project root.
 *
 * @param segments the path segments of the file, relative to the project root.
 * @returns the parsed JSON object.
 */
function readJson(...segments: string[]): Record<string, unknown> {
  const file = path.join(ROOT_DIR, ...segments);
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

// The feature flags of cdk.json, so the tests synthesize with the real flags.
const FEATURE_FLAGS = readJson("cdk.json").context as Record<string, unknown>;

/**
 * Synthesizes the stack in a fresh app, without Lambda bundling.
 *
 * The context is the cdk.json feature flags plus max-message-size and
 * api-log-level, which this helper sets. Bundling is skipped, so no esbuild,
 * Docker or AWS credentials are needed.
 *
 * @param contextOverrides context values that replace or add to the defaults.
 * @returns the template of the synthesized stack.
 */
function synthTemplate(contextOverrides: Record<string, unknown> = {}): Template {
  const app = new cdk.App({
    context: {
      ...FEATURE_FLAGS,
      "max-message-size": 1024,
      "api-log-level": "ERROR",
      "aws:cdk:bundling-stacks": [],
      ...contextOverrides,
    },
  });
  const stack = new ServerlessAsyncMessagingGatewayStack(
    app,
    "ServerlessAsyncMessagingGatewayStack",
  );
  return Template.fromStack(stack);
}

test("all Lambda functions run on Node.js 26", () => {
  const template = synthTemplate();

  template.resourceCountIs("AWS::Lambda::Function", 4);
  template.allResourcesProperties("AWS::Lambda::Function", {
    Runtime: "nodejs26.x",
  });
});

test("the functions load the Powertools layer of the installed logger version", () => {
  const logger = readJson(
    "node_modules",
    "@aws-lambda-powertools",
    "logger",
    "package.json",
  );
  const layerParameterPath = `/aws/service/powertools/typescript/generic/all/${logger.version as string}`;

  const template = synthTemplate();

  const layerParameters = template.findParameters("*", {
    Default: layerParameterPath,
  });
  const layerParameterIds = Object.keys(layerParameters);
  assert.equal(layerParameterIds.length, 1);
  template.allResourcesProperties("AWS::Lambda::Function", {
    Layers: [{ Ref: layerParameterIds[0] }],
  });
});

test("the WebSocket $connect route keeps its integration response", () => {
  const template = synthTemplate();

  template.resourceCountIs("AWS::ApiGatewayV2::IntegrationResponse", 1);
});

test("the token key keeps rotation on", () => {
  const template = synthTemplate();

  template.resourceCountIs("AWS::KMS::Key", 1);
  template.hasResourceProperties("AWS::KMS::Key", {
    EnableKeyRotation: true,
  });
});

test("both queues enforce SSL", () => {
  const template = synthTemplate();

  template.resourceCountIs("AWS::SQS::QueuePolicy", 2);
  template.allResourcesProperties("AWS::SQS::QueuePolicy", {
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({
          Effect: "Deny",
          Condition: { Bool: { "aws:SecureTransport": "false" } },
        }),
      ]),
    },
  });
});

test("the APIs keep their authorizers", () => {
  const template = synthTemplate();

  template.resourceCountIs("AWS::ApiGateway::Authorizer", 2);
  template.allResourcesProperties("AWS::ApiGateway::Authorizer", {
    Type: "COGNITO_USER_POOLS",
  });
  template.resourceCountIs("AWS::ApiGatewayV2::Authorizer", 1);
  template.hasResourceProperties("AWS::ApiGatewayV2::Authorizer", {
    AuthorizerType: "REQUEST",
  });

  const messageResources = template.findResources("AWS::ApiGateway::Resource", {
    Properties: { PathPart: "message" },
  });
  const messageResourceIds = Object.keys(messageResources);
  assert.equal(messageResourceIds.length, 1);
  template.hasResourceProperties("AWS::ApiGateway::Method", {
    HttpMethod: "POST",
    AuthorizationType: "AWS_IAM",
    ResourceId: { Ref: messageResourceIds[0] },
  });
});

test("an unknown API log level fails the synth", () => {
  assert.throws(() => synthTemplate({ "api-log-level": "BOGUS" }), {
    message: "Unknown API log level: BOGUS",
  });
});

test("destroy-all makes the stateful resources deletable", () => {
  const template = synthTemplate({ "destroy-all": true });

  template.resourceCountIs("AWS::DynamoDB::GlobalTable", 3);
  template.allResources("AWS::DynamoDB::GlobalTable", {
    DeletionPolicy: "Delete",
  });
  template.resourceCountIs("AWS::KMS::Key", 1);
  template.allResources("AWS::KMS::Key", { DeletionPolicy: "Delete" });
});

test("without destroy-all, the tables are kept", () => {
  const template = synthTemplate();

  template.resourceCountIs("AWS::DynamoDB::GlobalTable", 3);
  template.allResources("AWS::DynamoDB::GlobalTable", {
    DeletionPolicy: "Retain",
  });
});

test("the Connections stream retries a failing record at most 2 times", () => {
  const template = synthTemplate();

  template.resourceCountIs("AWS::Lambda::EventSourceMapping", 1);
  template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
    MaximumRetryAttempts: 2,
  });
});

/**
 * Asserts that both request models, Message and Process, limit the message
 * to the given length.
 *
 * @param template the synthesized template.
 * @param maxLength the expected maximum length of the message.
 */
function assertMessageMaxLength(template: Template, maxLength: number): void {
  template.resourceCountIs("AWS::ApiGateway::Model", 2);
  template.allResourcesProperties("AWS::ApiGateway::Model", {
    Schema: Match.objectLike({
      properties: Match.objectLike({
        message: Match.objectLike({ maxLength }),
      }),
    }),
  });
}

test("an unset max-message-size limits messages to 1024", () => {
  const template = synthTemplate({ "max-message-size": undefined });

  assertMessageMaxLength(template, 1024);
});

test("a max-message-size of digits is read as a number", () => {
  const template = synthTemplate({ "max-message-size": "2048" });

  assertMessageMaxLength(template, 2048);
});

for (const invalid of ["abc", 0, -5]) {
  test(`a max-message-size of ${JSON.stringify(invalid)} fails the synth`, () => {
    assert.throws(() => synthTemplate({ "max-message-size": invalid }), {
      message: `Invalid max-message-size: ${invalid}. It must be a positive integer.`,
    });
  });
}

// The committed template snapshot, relative to the project root.
const SNAPSHOT_FILE = path.join(ROOT_DIR, "test", "__snapshots__", "stack.template.json");

// The placeholder that replaces values that change with every source edit.
const ASSET_PLACEHOLDER = "<asset>";

/**
 * Replaces the values that change with every source edit by a placeholder:
 * every Lambda function's Code.S3Key and every aws:asset:* metadata value.
 *
 * @param template the synthesized template as JSON.
 * @returns a masked deep copy of the template.
 */
function maskAssets(template: Record<string, unknown>): Record<string, unknown> {
  const masked = structuredClone(template);
  const resources = (masked.Resources ?? {}) as Record<string, Record<string, any>>;
  for (const resource of Object.values(resources)) {
    if (resource.Type === "AWS::Lambda::Function" && resource.Properties?.Code?.S3Key !== undefined) {
      resource.Properties.Code.S3Key = ASSET_PLACEHOLDER;
    }
    const metadata = (resource.Metadata ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(metadata)) {
      if (key.startsWith("aws:asset:")) {
        metadata[key] = ASSET_PLACEHOLDER;
      }
    }
  }
  return masked;
}

test("the masked template matches the committed snapshot", () => {
  const masked = maskAssets(synthTemplate().toJSON());

  if (process.env.UPDATE_SNAPSHOT === "1") {
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, `${JSON.stringify(masked, null, 2)}\n`);
    return;
  }

  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8")) as unknown;
  assert.deepStrictEqual(
    masked,
    snapshot,
    "The template changed. If the change is intended, run: UPDATE_SNAPSHOT=1 node --test test/serverless-async-messaging-gateway.test.js",
  );
});
