/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

import * as cdk from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Node } from "constructs";
import { IConstruct } from "constructs";

// Powertools version to use
const POWERTOOLS_VERSION = "2.34.0";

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

/**
 * Applies the global removal policy to a Lambda function log group.
 *
 * @param lambdaFn the Lambda function to apply the policy to.
 * @deprecated Use logGroup property on NodejsFunction instead.
 */
export function applyLambdaLogRemovalPolicy(lambdaFn: lambda.IFunction): void {
  const removalPolicy = getRemovalPolicy(lambdaFn.node);
  if (removalPolicy) {
    lambdaFn.applyRemovalPolicy(removalPolicy);
  }
}

/**
 * Gets the maximum message size as set by the context 'max-message-size'.
 *
 * @param node the node to search for the context.
 * @returns the max message size.
 */
export function getMaxMessageSize(node: Node): number {
  return node.tryGetContext("max-message-size") as number;
}

/**
 * Returns the object to format the API Gateway logs as set by the context 'api-log-level'.
 *
 * The log level can be:
 * - ERROR: error only
 * - INFO: inforation and error
 * - FULL: inforation, error, and data details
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
 * This writes directly to the metadata key read by cdk-nag v3 instead of
 * calling `Validations.of().acknowledge()`, because the latter rejects rule
 * IDs containing more than one '::' delimiter, which happens on granular
 * findings that embed ARNs (e.g.
 * "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/...]").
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
