# serverless-async-messaging-gateway

Serverless gateway to manage asynchronous messages, responses, and notifications
typically produced by long running tasks, implemented using a CDK project.

This gateway receives the messages from other components of your system and it
sends the messages to the clients through WebSockets. The gateway also holds the
messages, if there is any delivery issue, to send them when the client
reconnects.

This solution has three components:

- The messaging gateway

  `lib/gateway.ts` - the gateway construct

  `lib/gateway.SendUnsentMessages.mjs` - the Lambda function to enqueue the
  pending messages when the client connects

  `assets/*.asl` - the AWS Step Function workflows

- The authentication component

  `lib/authentication.ts` - the authentication construct

  `lib/authentication.Generator.mjs` - the temporary token generator AWS Lambda
  function implementation

  `lib/authentication.Authorizer.mjs` - the AWS Lambda authorizer

- A sample application to simulate a long running async task

  `lib/application.ts` - the sample application construct

  `lib/application.sample.mjs` - the sample application AWS Lambda function

## Messaging gateway

![messaging gateway architecture](img/gateway.jpg)

1\) The user connects to the websocket to establish a communication path to
receive the messages. The connection is validated using a single use temporary
token using the Lambda authorizer provided by the Authentication component (see
the Authentication architecture). When the user is connected, the user ID and
the connection ID are stored at the Connections table.

2\) The user interacts with a system that gives asynchronous responses or
notifications.

3\) The system produces a result or notification which is sent to the Messaging
gateway through the _Message_ API Gateway. The authorization is validated
through AWS Identity and Access Management (IAM) permissions. The API Gateway
enqueues the message at the _Messages_ FIFO SQS queue where the message group ID
is the destination user's ID (in this sample, the Cognito's user ID) so a
sequence of results or notifications are kept in order.

4\) An EventBridge pipe polls the FIFO queue messages and starts synchronously
the _SendMessage_ Step Function to deliver the message. The execution is
synchronous and one message at a time to avoid out of order message delivery.

5\) The workflow retrieves the websocket's connection ID of the destination
user.

6\) If the websocket's connection ID is found, the workflow tries to send the
message to the user. If it is successful, the workflow finishes here.

7\) If the send returns `410 Gone`, the user is not connected anymore and the
message goes to the store message step. Any other delivery error fails the
execution: SQS delivers the message again, and after 3 receives it moves the
message to the dead-letter queue.

8\) If the connection ID is not found or the send returned `410 Gone`, the
message is stored at the _Messages_ table to be delivered when the user
reconnects. No other error stores the message.

9\) When the user connects (step 1), the connection ID is stored at the
_Connections_ table. Through DynamoDB streams, the _SendUnsentMessages_ Lambda
function is invoked to requeue the pending messages for the user.

10\) The Lambda function retrieves the pending messages for the user. A Lambda
function is used, instead of a Step Functions, because it is more simple to
paginate a query to the DynamoDB table.

11\) The _SendUnsentMessages_ Lambda function sends up to 10 messages a time in
batch to the _Messages_ FIFO queue. A random message deduplication ID is used
otherwise SQS would reject any attempt to send messages if the user reconnects
in less than 5 minutes. The steps 4 to 8 are executed for each message
requeued.

12\) The message is deleted from the Messages table.

**Notes**:

- The payload to the message gateway is a JSON object with the following
  properties:

  `userId` {string}: the user ID from the Cognito User Pool.

  `message` {string}: the message to send.

## Authentication component

![authentication component architecture](img/authentication.jpg)

1\) The users authenticate at an Cognito user pool to get an ID token.

2\) To authenticate at the messages WebSocket, the users request a single use
temporary token passing the ID token at the Authorization header.

3\) The API Gateway validates the ID token at the Cognito user pool.

4\) API Gateway invokes the Lambda function to generate the single use temporary
token.

5\) The _Generator_ Lambda function creates a JSON token with the issuer and
audience being the authentication service, the subject with the user ID, the
username with the preferred username, and the token expires after 30 seconds
This token is encrypt using a KMS key.

6\) The encrypted token in base64 is stored at the _TempTokens_ DynamoDB table
with a ttl attribute with the token expiration value.

7\) The user connects to the messages WebSocket passing the single use temporary
token at the query string “token”. The API Gateway invokes the Lambda authorizer
to validate the token. The Lambda authorizer deletes the token from the
_TempTokens_ table requesting to return the old record: if the returned record is
empty, the access is denied.

8\) The Lambda authorizer decrypts the single use temporary token and validates
the issuer, audience, and expiration. If there isn't any problem, the Lambda
authorizer returns a policy authorizing the connections with the principal as
the user ID and the username at the context.

## Deployment and tests

The Lambda functions run on Node.js 26, the newest LTS. The build and deploy
tooling runs on Node.js 24 or a newer LTS, with AWS Cloud Development Kit (CDK)
v2.

### Deployment

1. Authenticate your shell with AWS. Make sure to set the default AWS region in
   your environment setting the `AWS_DEFAULT_REGION` environment variable:

    ```sh
    export AWS_DEFAULT_REGION=<region>
    ```

2. Install the project dependencies:

   ```sh
   npm install
   ```

3. Bootstrap the AWS CDK in your account and region. This is needed only once
   per account and region:

    ```sh
    npx cdk bootstrap
    ```

4. Execute the deploy step:

    ```sh
    npx cdk deploy
    ```

    For development and test environments, you can pass the `destroy-all`
    context option so `cdk destroy` also removes stateful resources like the
    DynamoDB tables and the KMS key:

    ```sh
    npx cdk deploy -c destroy-all=true
    ```

### Testing

To test, you will use a Node.js script (`bin/msg.mjs`). Follow these steps:

1. Authenticate your shell with AWS. Make sure to set the default AWS region in
   your environment:

    ```sh
    export AWS_DEFAULT_REGION=<region>
    ```

2. Create a user at the Cognito user pool while defining the user's password
   (should have at least 8 characters combining uppercase, lowercase, numbers,
   and special):

   `node bin/msg.mjs create-user -p '<password>'`

3. Authenticate the user:

   ``eval `node bin/msg.mjs auth -p '<password>'` ``

   Copy the generated ID token.

4. Connect to the messages WebSocket:

   `node bin/msg.mjs connect-websocket`

5. In a new terminal:

   1. Authenticate your shell with AWS. Make sure to set the default AWS region
      in your environment:

       ```sh
       export AWS_DEFAULT_REGION=<region>
       ```

   2. Set the `ID_TOKEN` environment variable in this new terminal:

       `export ID_TOKEN="<the ID token from step 3>"`
   
   3. Send a message running:

       `node bin/msg.mjs send-message "Serverless is cool" -w 20`

       The message goes to you. To send it to another user, like in a
       messaging app, add `--to <user-id>` with that user's Cognito user ID
       (`sub`). The sample application accepts any user ID from any signed-in
       user; a real application would check who may send to whom.

6. Stop the WebSocket connection created at step 4.

7. Send 3 to 5 different messages as you did in step 5.3 in the second terminal.

8. Reconnect the WebSocket in the first terminal as you did in step 4 and check
   if you receive the messages that were sent in step 7.

### Clean up

Run:

```sh
npx cdk destroy
```

If you deployed without the `destroy-all` context option, `cdk destroy` keeps
these resources. To remove them:

- The 3 DynamoDB tables (_Connections_, _Messages_ and _TempTokens_): delete
  them in the DynamoDB console.
- The KMS key that encrypts the temporary tokens: schedule its deletion in the
  AWS KMS console. KMS deletes the key only after the waiting period you choose
  (7 to 30 days), not at once.
- The Cognito user pool: delete it in the Amazon Cognito console.
- The CloudWatch Logs groups of the stack: the 4 Lambda function log groups,
  the 4 API access log groups and the Step Functions log group
  _/aws/vendedlogs/states/ServerlessAsyncMessagingGatewayStack-SendMessage_.
  Delete them in the CloudWatch Logs console; they have
  _ServerlessAsyncMessaging_ in the name.

If you deployed with the `destroy-all` context option, `cdk destroy` also
removes the resources above, except that the KMS key is scheduled for
deletion: it stays in the pending deletion state for the waiting period and
is deleted after it, not at once.

With or without `destroy-all`, these are left behind and you remove them by
hand:

- The API Gateway execution log groups. API Gateway creates them outside the
  stack, so `cdk destroy` can't delete them: one
  `API-Gateway-Execution-Logs_<api-id>/prod` for each of the 3 REST APIs
  (_Message_, _GetToken_ and _Process_), and `/aws/apigateway/<api-id>/prod`
  for the WebSocket API. Delete them in the CloudWatch Logs console.
- The account-wide API Gateway CloudWatch Logs role setting. The stack sets it
  for the account and region, and after the stack is deleted it still names
  the deleted role. First check whether other APIs in the account and region
  log to CloudWatch and rely on it. Then either clear the setting, or point it
  at an existing role, in the API Gateway console under **Settings**, or with
  `aws apigateway update-account`.

### Troubleshooting

1. ``InvalidPasswordException``

    If you have encountered the "Invalid Password Exception", delete the
    default user `testUser` in the Amazon Cognito user pool, then restart from
    Testing step 1 with a password that meets the policy in step 2.

## Security

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more
information.

## License

This library is licensed under the MIT-0 License. See the LICENSE file.
