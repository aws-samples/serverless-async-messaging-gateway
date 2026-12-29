/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

import * as cdk from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Node } from "constructs";
import { IConstruct } from "constructs";

// Powertools version to use
const POWERTOOLS_VERSION = "2.37.0";

// The format for the API Gateway access logs
export const ACCESS_LOG_FORMAT =
  apigateway.AccessLogFormat.jsonWithStandardFields();

/**
 * Gets the global Removal Policy configuration as set by the context 'destroy-all'.
 *
 * If 'destroy-all' is true, the Removal Policy will be set to DESTROY. Use this
 * configuration in testing and development environments.
 *
 * @param node the node to search for the context.
 * @returns the policy configuration or undefined if not set.
 */
export function getRemovalPolicy(node: Node): cdk.RemovalPolicy | undefined {
  return node.tryGetContext("destroy-all")
    ? cdk.RemovalPolicy.DESTROY
    : undefined;
}

// The maximum message size when the context 'max-message-size' is not set
const DEFAULT_MAX_MESSAGE_SIZE = 1024;

/**
 * Gets the maximum message size as set by the context 'max-message-size'.
 *
 * The value is a positive integer, or a string of digits with a positive
 * value, as given on the command line with `-c max-message-size=2048`.
 *
 * @param node the node to search for the context.
 * @returns the max message size, 1024 when the context is not set.
 * @throws Error if max-message-size is not a positive integer.
 */
export function getMaxMessageSize(node: Node): number {
  const value: unknown = node.tryGetContext("max-message-size");

  if (value === undefined) {
    return DEFAULT_MAX_MESSAGE_SIZE;
  }
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Number(value);
  }
  throw new Error(
    `Invalid max-message-size: ${String(value)}. It must be a positive integer.`,
  );
}

/**
 * Returns the object to format the API Gateway logs as set by the context 'api-log-level'.
 *
 * The log level can be:
 * - ERROR: error only
 * - INFO: information and error
 * - FULL: information, error, and data details
 *
 * @param node the node to search for the context.
 * @returns the object snippet with the configuration to apply to the API Gateway stage.
 * @throws Error if the api-log-level is not set correctly.
 */
export function getApiLog(node: Node): apigateway.StageOptions {
  const logLevel: unknown = node.tryGetContext("api-log-level");

  switch (logLevel) {
    case undefined:
      return {};
    case "ERROR":
      return {
        loggingLevel: apigateway.MethodLoggingLevel.ERROR,
      };
    case "INFO":
      return {
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
      };
    case "FULL":
      return {
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
        dataTraceEnabled: true,
      };
    default:
      throw new Error(`Unknown API log level: ${logLevel as string}`);
  }
}

// Holds the created Powertools Layers per stack.
const POWERTOOLS_LAYERS = new Map<cdk.Stack, lambda.ILayerVersion>();

/**
 * Acknowledges cdk-nag rule findings on a construct.
 *
 * This is a workaround: `Validations.of().acknowledge()` rejects rule IDs
 * that contain more than one '::' delimiter, which granular findings that
 * embed ARNs have (e.g.
 * "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/...]").
 * So this writes directly to the metadata key that cdk-nag v3 reads.
 *
 * @param construct the construct whose subtree the acknowledgment applies to.
 * @param rules the rule findings to acknowledge.
 */
export function acknowledgeNag(
  construct: IConstruct,
  ...rules: { id: string; reason: string }[]
): void {
  for (const rule of rules) {
    construct.node.addMetadata(
      cdk.Validations.ACKNOWLEDGED_RULES_METADATA_KEY,
      { [rule.id]: rule.reason },
      { stackTrace: false },
    );
  }
}

/**
 * Returns the Powertools Layer for the current region via SSM parameter lookup.
 *
 * @param construct the construct to base the layer lookup on.
 * @returns the Layer version.
 */
export function getPowertoolsLayer(
  construct: IConstruct,
): lambda.ILayerVersion {
  const stack = cdk.Stack.of(construct);

  if (POWERTOOLS_LAYERS.has(stack)) {
    const powertoolsLayer = POWERTOOLS_LAYERS.get(stack);
    if (powertoolsLayer !== undefined) return powertoolsLayer;
  }

  const layerArn = ssm.StringParameter.valueForStringParameter(
    stack,
    `/aws/service/powertools/typescript/generic/all/${POWERTOOLS_VERSION}`,
  );

  const powertoolsLayer = lambda.LayerVersion.fromLayerVersionArn(
    stack,
    "PowertoolsLayer",
    layerArn,
  );

  POWERTOOLS_LAYERS.set(stack, powertoolsLayer);

  return powertoolsLayer;
}
