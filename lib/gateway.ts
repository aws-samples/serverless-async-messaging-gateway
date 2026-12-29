/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

import * as cdk from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as apigatewayv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as authorizers from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as eventsources from "aws-cdk-lib/aws-lambda-event-sources";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as pipes from "aws-cdk-lib/aws-pipes";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { Construct, IConstruct } from "constructs";

import * as utils from "./utils";

const MESSAGE_PATH = "message";

export interface GatewayProps {
  // The Lambda token authorizer to authorize a websocket connection
  tokenAuthorizerFn: lambda.IFunction;
}

/**
 * Creates the asynchronous messaging gateway.
 */
export class Gateway extends Construct {
  // URL to request to send a message
  public readonly messageUrl: string;

  // The send message API
  private readonly messageApi: apigateway.IRestApi;

  // The API Gateway account setting with the CloudWatch Logs role
  private readonly apiGatewayAccount: apigateway.CfnAccount;

  /**
   * Constructs the gateway.
   */
  constructor(scope: Construct, id: string, props: GatewayProps) {
    super(scope, id);

    const connectionsTable = this.createConnectionsTable();

    const messagesTable = this.createMessagesTable();

    const messagesQueue = this.createMessagesQueue();

    const apiGatewayAccount = this.createApiGatewayAccount();
    this.apiGatewayAccount = apiGatewayAccount;

    const { messagesWebsocket, stage } = this.createMessagesWebsocket(
      apiGatewayAccount,
      props.tokenAuthorizerFn,
      connectionsTable,
    );

    this.createSendMessageSfn(
      messagesQueue,
      messagesTable,
      connectionsTable,
      messagesWebsocket,
      stage.stageName,
    );

    this.createSendUnsentMessagesLambda(
      messagesTable,
      messagesQueue,
      connectionsTable,
    );

    const messageApi = this.createMessageApi(apiGatewayAccount, messagesQueue);

    this.messageUrl = `${messageApi.url}message`;
    this.messageApi = messageApi;

    new cdk.CfnOutput(this, "WebsocketUrl", {
      value: stage.url,
    });
  }

  /**
   * Creates the Connections table.
   *
   * The records has the following properties:
   * - userId {PK, string}: the user ID from the Cognito User Pool.
   * - connectionId {string}: the WebSocket connection ID.
   *
   * @returns the table reference.
   */
  private createConnectionsTable(): dynamodb.ITable {
    let removalPolicy;
    if (this.node.tryGetContext("destroy-all")) {
      removalPolicy = cdk.RemovalPolicy.DESTROY;
    }

    const connectionsTable = new dynamodb.TableV2(this, "Connections", {
      partitionKey: { name: "userId", type: dynamodb.AttributeType.STRING },
      dynamoStream: dynamodb.StreamViewType.NEW_IMAGE,
      billing: dynamodb.Billing.onDemand(),
      removalPolicy,
    });

    return connectionsTable;
  }

  /**
   * Creates the Messages table.
   *
   * The records have the following properties:
   * - userId {PK, string}: the user ID from the Cognito User Pool.
   * - timestamp {SK, number}: the timestamp of the message when the gateway received it for the first time.
   * - message {string}: the message to send.
   *
   * @returns the table reference.
   */
  private createMessagesTable(): dynamodb.ITable {
    let removalPolicy;
    if (this.node.tryGetContext("destroy-all")) {
      removalPolicy = cdk.RemovalPolicy.DESTROY;
    }

    const messagesTable = new dynamodb.TableV2(this, "Messages", {
      partitionKey: { name: "userId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
      billing: dynamodb.Billing.onDemand(),
      removalPolicy,
    });

    return messagesTable;
  }

  /**
   * Creates the FIFO queue with the messages to send.
   *
   * The messages have the following body:
   * - userId {string}: the user ID from the Cognito User Pool.
   * - timestamp {number}: the timestamp of the message when the gateway received it for the first time.
   * - message {string}: the message to send.
   *
   * The Message Group ID is the userId to keep the messages ordered.
   *
   * In each try, a new Message Deduplication ID is created so it can retry to send the message as soon as the client is connected.
   *
   * @returns the SQS FIFO queue reference.
   */
  private createMessagesQueue(): sqs.IQueue {
    const messagesDLQ = new sqs.Queue(this, "MessagesDeadLetterQueue", {
      fifo: true,
      enforceSSL: true,
      removalPolicy: utils.getRemovalPolicy(this.node),
    });

    const messagesQueue = new sqs.Queue(this, "MessagesQueue", {
      fifo: true,
      enforceSSL: true,
      deadLetterQueue: {
        maxReceiveCount: 3,
        queue: messagesDLQ,
      },
      removalPolicy: utils.getRemovalPolicy(this.node),
    });

    return messagesQueue;
  }

  /**
   * Creates the API Gateway Account with permission to push to CloudWatch Logs.
   *
   * @returns reference to the API Gateway account.
   */
  private createApiGatewayAccount(): apigateway.CfnAccount {
    const role = new iam.Role(this, "CloudWatchRole", {
      assumedBy: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    });

    role.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName(
        "service-role/AmazonAPIGatewayPushToCloudWatchLogs",
      ),
    );

    utils.acknowledgeNag(role, {
      id: "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs]",
      reason:
        "As the API Gateway CloudWatch role is a singleton, it needs the managed policy to share the same role to all API Gateways.",
    });

    const apiGatewayAccount = new apigateway.CfnAccount(this, "Account", {
      cloudWatchRoleArn: role.roleArn,
    });

    return apiGatewayAccount;
  }

  /**
   * Creates the messages websocket.
   *
   * @param apiGatewayAccount the API Gateway account.
   * @param authorizerFn the Lambda authorizer function that authorizes websocket connections.
   * @param connectionsTable the Connections table.
   * @returns details of the websocket API.
   */
  private createMessagesWebsocket(
    apiGatewayAccount: apigateway.CfnAccount,
    authorizerFn: lambda.IFunction,
    connectionsTable: dynamodb.ITable,
  ): {
    messagesWebsocket: apigatewayv2.WebSocketApi;
    stage: apigatewayv2.WebSocketStage;
  } {
    const connectionsIntegrationRole = new iam.Role(
      this,
      "ConnectionsIntegrationRole",
      {
        assumedBy: new iam.ServicePrincipal("apigateway.amazonaws.com"),
      },
    );

    connectionsIntegrationRole.addToPolicy(
      new iam.PolicyStatement({
        resources: [connectionsTable.tableArn],
        actions: ["dynamodb:PutItem"],
      }),
    );

    // Integration with the DynamoDB to store the connection ID of the connected user.
    const connectionsIntegration = new integrations.WebSocketAwsIntegration(
      "ConnectionsIntegration",
      {
        integrationUri: cdk.Stack.of(connectionsTable).formatArn({
          service: "apigateway",
          account: "dynamodb",
          resource: "action/PutItem",
        }),
        credentialsRole: connectionsIntegrationRole,
        integrationMethod: "POST",
        passthroughBehavior: apigatewayv2.PassthroughBehavior.NEVER,
        requestTemplates: {
          $default: JSON.stringify({
            Item: {
              userId: { S: "$context.authorizer.principalId" },
              connectionId: { S: "$context.connectionId" },
            },
            TableName: connectionsTable.tableName,
          }),
        },
        templateSelectionExpression: "\\$default",
      },
    );

    const authorizer = new authorizers.WebSocketLambdaAuthorizer(
      "TokenAuthorizer",
      authorizerFn,
      {
        identitySource: ["route.request.querystring.token"],
      },
    );

    const messagesWebsocket = new apigatewayv2.WebSocketApi(this, "Websocket", {
      apiName: "MessagesWebsocket",
      routeSelectionExpression: "$request.body.action",
      connectRouteOptions: {
        integration: connectionsIntegration,
        authorizer,
        returnResponse: true,
      },
    });

    messagesWebsocket.node.addDependency(apiGatewayAccount);

    // The L2 constructs don't support websocket integration responses yet, so
    // use the L1 resource to map the DynamoDB 200 response to complete the
    // $connect handshake. The WebSocketIntegration construct is created by the
    // route when the integration is bound to it.
    const integration = messagesWebsocket.node
      .findChild("$connect-Route")
      .node.findChild(
        "ConnectionsIntegration",
      ) as apigatewayv2.WebSocketIntegration;

    new apigatewayv2.CfnIntegrationResponse(
      this,
      "ConnectionsIntegrationResponse",
      {
        apiId: messagesWebsocket.apiId,
        integrationId: integration.integrationId,
        integrationResponseKey: "/200/",
      },
    );

    const logGroup = new logs.LogGroup(this, "WebsocketAccessLogs", {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: utils.getRemovalPolicy(this.node),
    });

    const stage = new apigatewayv2.WebSocketStage(this, "WebsocketStage", {
      webSocketApi: messagesWebsocket,
      stageName: "prod",
      autoDeploy: true,
      accessLogSettings: {
        destination: new apigatewayv2.LogGroupLogDestination(logGroup),
        format: utils.ACCESS_LOG_FORMAT,
      },
    });

    // The L2 WebSocketStage doesn't expose the default route logging level,
    // so configure it on the underlying L1 stage resource.
    const logSettings = utils.getApiLog(this.node);
    if (logSettings.loggingLevel !== undefined) {
      const cfnStage = stage.node.defaultChild as apigatewayv2.CfnStage;
      cfnStage.defaultRouteSettings = {
        loggingLevel: logSettings.loggingLevel,
        dataTraceEnabled: logSettings.dataTraceEnabled ?? false,
      };
    }

    return { messagesWebsocket, stage };
  }

  /**
   * Create the Step Functions to send a message to the user.
   *
   * @param messagesQueue the Messages SQS queue.
   * @param messagesTable the Messages DynamoDB table.
   * @param connectionsTable the Connections DynamoDB table.
   * @param messagesWebsocket the websocket API.
   * @param apiStage the websocket API stage.
   * @returns the Step Functions reference.
   */
  private createSendMessageSfn(
    messagesQueue: sqs.IQueue,
    messagesTable: dynamodb.ITable,
    connectionsTable: dynamodb.ITable,
    messagesWebsocket: apigatewayv2.IWebSocketApi,
    apiStage: string,
  ): sfn.IStateMachine {
    const sendMessageSfnRole = new iam.Role(this, "SendMessageSfnRole", {
      assumedBy: new iam.ServicePrincipal("states.amazonaws.com"),
    });
    messagesTable.grantReadWriteData(sendMessageSfnRole);
    connectionsTable.grantReadData(sendMessageSfnRole);

    sendMessageSfnRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["execute-api:ManageConnections"],
        resources: [
          cdk.Stack.of(messagesWebsocket).formatArn({
            service: "execute-api",
            resource: `${messagesWebsocket.apiId}/${apiStage}/POST/@connections/*`,
          }),
        ],
      }),
    );

    utils.acknowledgeNag(
      sendMessageSfnRole,
      {
        id: "AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:execute-api:<AWS::Region>:<AWS::AccountId>:<GatewayWebsocket5BBE42B0>/prod/POST/@connections/*]",
        reason: "The connection ID is created dynamically during execution.",
      },
      {
        id: "AwsSolutions-IAM5[Resource::*]",
        reason:
          "X-Ray tracing actions and CloudWatch Logs delivery for the state machine can't be restricted to specific resources.",
      },
    );

    const sendMessageSfnLog = new logs.LogGroup(this, "SendMessageSfnLog", {
      retention: logs.RetentionDays.ONE_DAY,
      // The /aws/vendedlogs/ prefix avoids CloudWatch Logs resource policy
      // size limits for vended logs. The stack name makes it unique so the
      // stack can be deployed more than once in the same account and region.
      logGroupName: `/aws/vendedlogs/states/${
        cdk.Stack.of(this).stackName
      }-SendMessage`,
      removalPolicy: utils.getRemovalPolicy(this.node),
    });

    sendMessageSfnLog.grantWrite(sendMessageSfnRole);

    const logsOpt = {
      destination: sendMessageSfnLog,
      level: sfn.LogLevel.ALL,
      includeExecutionData: true,
    };

    const sendMessageSfn = new sfn.StateMachine(this, "SendMessage", {
      definitionBody: sfn.DefinitionBody.fromFile("assets/SendMessage.asl"),
      definitionSubstitutions: {
        MessagesTable: messagesTable.tableName,
        ConnectionsTable: connectionsTable.tableName,
        ApiEndpoint: `${messagesWebsocket.apiId}.execute-api.${
          cdk.Stack.of(this).region
        }.amazonaws.com`,
        ApiStage: apiStage,
        partition: cdk.Stack.of(this).partition,
      },
      stateMachineType: sfn.StateMachineType.EXPRESS,
      role: sendMessageSfnRole,
      logs: logsOpt,
      tracingEnabled: true,
      removalPolicy: utils.getRemovalPolicy(this.node),
    });

    // EventBridge Pipe to start the Step Functions execution when a message is received at the Messages FIFO queue.

    const pipeRole = new iam.Role(this, "MessagePipeRole", {
      assumedBy: new iam.ServicePrincipal("pipes.amazonaws.com"),
    });

    new pipes.CfnPipe(this, "MessagesPipe", {
      roleArn: pipeRole.roleArn,
      source: messagesQueue.queueArn,
      target: sendMessageSfn.stateMachineArn,
      targetParameters: {
        stepFunctionStateMachineParameters: {
          invocationType: "REQUEST_RESPONSE",
        },
        inputTemplate: '{"body":<$.body>,"messageId":"<$.messageId>"}',
      },
    });

    messagesQueue.grantConsumeMessages(pipeRole);
    sendMessageSfn.grantStartSyncExecution(pipeRole);

    return sendMessageSfn;
  }

  /**
   * Create the Lambda function to send the pending messages to the SendMessage Step Function.
   *
   * @param messagesTable the Messages DynamoDB table.
   * @param messagesQueue the Messages SQS queue.
   * @param connectionsTable the Connections DynamoDB table.
   */
  private createSendUnsentMessagesLambda(
    messagesTable: dynamodb.ITable,
    messagesQueue: sqs.IQueue,
    connectionsTable: dynamodb.ITable,
  ) {
    // Lambda function to retrieve the pending messages and send to the Messages FIFO queue when a
    // new connection is made.
    const role = new iam.Role(this, "SendUnsentMessagesRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    });

    const sendUnsentMessagesLogGroup = new logs.LogGroup(
      this,
      "SendUnsentMessagesLogGroup",
      {
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: utils.getRemovalPolicy(this.node),
      },
    );

    sendUnsentMessagesLogGroup.grantWrite(role);

    const lambdaFn = new nodejs.NodejsFunction(this, "SendUnsentMessages", {
      architecture: lambda.Architecture.ARM_64,
      runtime: lambda.Runtime.NODEJS_26_X,
      timeout: cdk.Duration.seconds(30),
      role: role,
      layers: [utils.getPowertoolsLayer(this)],
      logGroup: sendUnsentMessagesLogGroup,
      bundling: {
        externalModules: [
          "@aws-sdk/*",
          "@aws-lambda-powertools/commons",
          "@aws-lambda-powertools/logger",
          "@aws-lambda-powertools/metrics",
          "@aws-lambda-powertools/tracer",
        ],
        format: nodejs.OutputFormat.ESM,
        target: "node26",
        minify: true,
        sourceMap: true,
      },
      environment: {
        MESSAGES_TABLE: messagesTable.tableName,
        MESSAGES_QUEUE_URL: messagesQueue.queueUrl,
        NODE_OPTIONS: "--enable-source-maps",
        POWERTOOLS_SERVICE_NAME: "send-unsent-messages",
      },
    });

    messagesTable.grantReadWriteData(lambdaFn);
    messagesQueue.grantSendMessages(lambdaFn);

    // Integrates with the Connections DynamoDB stream to start execution when a new websocket connection is made

    if (connectionsTable.tableStreamArn === undefined) {
      throw new Error(
        "DynamoDB Streams is not enabled for the Connections table",
      );
    }

    // A record that keeps failing is retried 2 times and then dropped, and the
    // rest of the batch after it is dropped too. Their messages stay in the
    // Messages table and are sent on the user's next connection.
    lambdaFn.addEventSource(
      new eventsources.DynamoEventSource(connectionsTable, {
        reportBatchItemFailures: true,
        retryAttempts: 2,
        startingPosition: lambda.StartingPosition.LATEST,
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.or("INSERT", "MODIFY"),
          }),
        ],
      }),
    );
  }

  /**
   * Create the REST API to send message.
   *
   * The API has the following resource:
   * - POST /message: to send a message.
   *
   * The payload needs to have the following properties:
   * - userId {string}: the user ID of the user to send the message to as in the Cognito User Pool.
   * - message {string}: the message to send.
   *
   * @param apiGatewayAccount the API Gateway account.
   * @param messagesQueue the Messages SQS queue to send the message to.
   * @returns the reference to the REST API.
   */
  private createMessageApi(
    apiGatewayAccount: apigateway.CfnAccount,
    messagesQueue: sqs.IQueue,
  ): apigateway.RestApi {
    const logGroup = new logs.LogGroup(this, "MessageApiAccessLogs", {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: utils.getRemovalPolicy(this.node),
    });

    const deployOptions: apigateway.StageOptions = {
      ...utils.getApiLog(this.node),
      accessLogDestination: new apigateway.LogGroupLogDestination(logGroup),
      accessLogFormat: utils.ACCESS_LOG_FORMAT,
    };

    const messageApi = new apigateway.RestApi(this, "Message", {
      deploy: true,
      deployOptions,
      endpointTypes: [apigateway.EndpointType.REGIONAL],
    });

    messageApi.node.addDependency(apiGatewayAccount);

    const messageResource = messageApi.root.addResource(MESSAGE_PATH);

    const messageIntegrationRole = new iam.Role(
      this,
      "MessageIntegrationRole",
      {
        assumedBy: new iam.ServicePrincipal("apigateway.amazonaws.com"),
      },
    );

    messagesQueue.grantSendMessages(messageIntegrationRole);

    const messageModel = messageApi.addModel("MessageModel", {
      schema: {
        type: apigateway.JsonSchemaType.OBJECT,
        properties: {
          userId: {
            type: apigateway.JsonSchemaType.STRING,
            minLength: 1,
          },
          message: {
            type: apigateway.JsonSchemaType.STRING,
            maxLength: utils.getMaxMessageSize(this.node),
          },
        },
        required: ["userId", "message"],
        additionalProperties: false,
      },
    });

    // Send the received message to the Messages Queue.
    const sqsIntegration = new apigateway.AwsIntegration({
      service: "sqs",
      path: `${cdk.Stack.of(this).account}/${messagesQueue.queueName}`,
      options: {
        credentialsRole: messageIntegrationRole,
        passthroughBehavior: apigateway.PassthroughBehavior.NEVER,
        requestParameters: {
          "integration.request.header.Content-Type":
            "'application/x-www-form-urlencoded'",
        },
        requestTemplates: {
          "application/json":
            "#set($body = $input.path('$'))\n#set($body.timestamp = $context.requestTimeEpoch)\nAction=SendMessage&MessageBody=$util.urlEncode($input.json('$'))&MessageDeduplicationId=$util.urlEncode($context.extendedRequestId)&MessageGroupId=$util.urlEncode($input.path('$.userId'))",
        },
        integrationResponses: [
          {
            statusCode: "200",
          },
          {
            statusCode: "400",
            selectionPattern: "4\\d{2}",
          },
          {
            statusCode: "500",
            selectionPattern: "5\\d{2}",
          },
        ],
      },
    });

    const postMethod = messageResource.addMethod("POST", sqsIntegration, {
      authorizationType: apigateway.AuthorizationType.IAM,
      methodResponses: [
        {
          statusCode: "200",
        },
        {
          statusCode: "400",
        },
        {
          statusCode: "500",
        },
      ],
      requestValidatorOptions: {
        validateRequestBody: true,
        validateRequestParameters: true,
      },
      requestModels: {
        "application/json": messageModel,
      },
    });

    utils.acknowledgeNag(postMethod, {
      id: "AwsSolutions-COG4",
      reason: "The API GW POST uses IAM as the authorizer, not Cognito.",
    });

    utils.acknowledgeNag(messageApi, {
      id: "AwsSolutions-APIG3",
      reason:
        "WAF is not required for this demo application. It should be considered for production.",
    });

    return messageApi;
  }

  /**
   * Makes the given constructs depend on the API Gateway account setting, so
   * the CloudWatch Logs role is set before an API stage that logs is created.
   *
   * @param constructs the constructs, such as REST API stages, to create after the account setting.
   */
  public addAccountDependency(...constructs: IConstruct[]): void {
    for (const construct of constructs) {
      construct.node.addDependency(this.apiGatewayAccount);
    }
  }

  /**
   * Grant invoke to the message API to a Lambda function.
   *
   * @param lambdaFn the Lambda function that will use the gateway to send message.
   */
  public grantInvoke(lambdaFn: lambda.IFunction): void {
    lambdaFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["execute-api:Invoke"],
        resources: [
          cdk.Stack.of(this.messageApi).formatArn({
            service: "execute-api",
            resource: `${this.messageApi.restApiId}/${this.messageApi.deploymentStage.stageName}/POST/message`,
          }),
        ],
      }),
    );
  }
}
