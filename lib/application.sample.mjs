/*! Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. */
/*! SPDX-License-Identifier: MIT-0 */

import { Logger } from "@aws-lambda-powertools/logger";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";

const MESSAGE_API = process.env.MESSAGE_API;

const logger = new Logger();

/**
 * Sleep for wait seconds.
 * @param {number} wait time to wait in seconds.
 * @returns {Promise<void>}
 */
async function sleep(wait) {
  return new Promise((resolve) => setTimeout(resolve, wait * 1000));
}

/**
 * Event handler.
 *
 * The recipient is body.userId when the request sets it, so a user can send a
 * message to any user, like in a messaging app. Without it, the recipient is
 * the caller: API Gateway sets event.callerId from the sub claim of the
 * caller's ID token.
 *
 * @param {any} event the event object, with the request body and the caller's ID.
 * @returns {any} the response object.
 */
export async function handler(event) {
  logger.removeKeys(["userId"]);

  const body = JSON.parse(event.body);
  // An empty callerId means the claim was missing.
  const userId = body.userId || event.callerId || undefined;

  if (
    body.wait === undefined ||
    userId === undefined ||
    body.message === undefined
  ) {
    logger.error("Missing required parameters", {
      "body.wait": body.wait ? "ok" : "missing",
      userId: userId ? "ok" : "missing",
      "body.message": body.message ? "ok" : "missing",
    });
    return {
      statusCode: 400,
      body: JSON.stringify({
        message: "Missing required parameters.",
      }),
    };
  }

  const { message } = body;
  const wait = Math.min(15 * 60, body.wait);
  const url = new URL(MESSAGE_API);

  logger.appendKeys({ userId });

  logger.info("Sleeping to simulate some processing", { wait_seconds: wait });
  await sleep(wait);

  logger.info("Sending message to the user");

  const reqBody = JSON.stringify({ userId, message });

  // Sign the request with AWS SigV4
  const signer = new SignatureV4({
    service: "execute-api",
    region: process.env.AWS_REGION,
    credentials: defaultProvider(),
    sha256: Sha256,
  });

  const request = {
    method: "POST",
    protocol: url.protocol,
    hostname: url.host,
    path: url.pathname,
    headers: {
      "Content-Type": "application/json",
      host: url.host,
    },
    body: reqBody,
  };

  const signedRequest = await signer.sign(request);

  try {
    const response = await fetch(MESSAGE_API, {
      method: "POST",
      headers: signedRequest.headers,
      body: reqBody,
    });

    logger.info("Response status code", { statusCode: response.status });

    if (!response.ok) {
      const responseBody = await response.text();
      logger.error("Error sending message", {
        statusCode: response.status,
        body: responseBody,
      });
      return {
        statusCode: 500,
        body: JSON.stringify({
          message: "Error sending message.",
        }),
      };
    }

    return {
      statusCode: 200,
      body: JSON.stringify({
        message: `Sent message to ${userId} after ${wait} seconds.`,
      }),
    };
  } catch (err) {
    logger.error("Error sending message", { error: err.message });
    return {
      statusCode: 500,
      body: JSON.stringify({
        message: "Error sending message.",
      }),
    };
  }
}
