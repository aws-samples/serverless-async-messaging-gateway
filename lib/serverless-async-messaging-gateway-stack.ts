/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";

import { Authentication } from "./authentication";
import { Gateway } from "./gateway";
import { Application } from "./application";

export class ServerlessAsyncMessagingGatewayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const authentication = new Authentication(this, "Authentication", {
      service: "auth",
    });

    const gateway = new Gateway(this, "Gateway", {
      tokenAuthorizerFn: authentication.tokenAuthorizerFn,
    });

    const app = new Application(this, "SampleApp", {
      messageUrl: gateway.messageUrl,
      userPool: authentication.userPool,
    });

    gateway.grantInvoke(app.lambdaFn);

    // The GetToken and Process stages log to CloudWatch, so they need the
    // account's CloudWatch Logs role set first.
    gateway.addAccountDependency(
      authentication.getTokenApi.deploymentStage,
      app.processApi.deploymentStage,
    );
  }
}
