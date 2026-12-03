// The Deps used when running in Lambda: the DynamoDB Store and a Transport that posts
// through the API Gateway management endpoint. Written against real AWS only — nothing
// here runs in tests, which use the in-memory adapters.
import { randomUUID } from 'node:crypto';
import {
  ApiGatewayManagementApiClient,
  GoneException,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import { FILE_LINK_TTL_SECONDS, INVITATION_TTL_SECONDS, MESSAGE_TTL_SECONDS } from 'tc-protocol';
import type { Deps, Transport } from '../core/ports';
import { DynamoStore } from './dynamodb-store';
import { S3FileStorage } from './s3-file-storage';

// Kept across invocations of a warm Lambda; one deployment talks to one endpoint.
let store: DynamoStore | undefined;
let files: S3FileStorage | undefined;
const managementClients = new Map<string, ApiGatewayManagementApiClient>();

function apiGatewayTransport(endpoint: string): Transport {
  const client =
    managementClients.get(endpoint) ??
    managementClients
      .set(endpoint, new ApiGatewayManagementApiClient({ endpoint }))
      .get(endpoint)!;
  return {
    async post(connectionId, event) {
      try {
        await client.send(
          new PostToConnectionCommand({ ConnectionId: connectionId, Data: JSON.stringify(event) }),
        );
        return true;
      } catch (error) {
        // "That connection no longer exists" is an answer, not a failure.
        if (error instanceof GoneException) return false;
        throw error;
      }
    },
  };
}

/**
 * Deps for one websocket event. The request context names the API and stage the event
 * came in on, which is where answers must be posted back.
 */
export function awsDeps(requestContext: { domainName: string; stage: string }): Deps {
  const table = process.env.DYNAMODB_TABLE;
  if (!table) throw new Error('DYNAMODB_TABLE is not set');
  store ??= new DynamoStore(table);
  // Files on S3 if the deployment has a bucket (infra/s3); without one, asking for a file
  // link is answered files_unavailable. Links are signed with the Lambda's role (D25).
  const bucket = process.env.FILES_BUCKET;
  if (bucket && files?.bucket !== bucket) files = new S3FileStorage({ bucket });
  return {
    store,
    transport: apiGatewayTransport(`https://${requestContext.domainName}/${requestContext.stage}`),
    now: () => Math.floor(Date.now() / 1000),
    newId: randomUUID,
    messageTtlSeconds: MESSAGE_TTL_SECONDS,
    // Invitations and contacts live in the same table (D16).
    contacts: store,
    invitationTtlSeconds: INVITATION_TTL_SECONDS,
    ...(bucket && { files }),
    fileLinkTtlSeconds: FILE_LINK_TTL_SECONDS,
  };
}
