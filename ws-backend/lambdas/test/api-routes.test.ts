// The API Gateway in front of the backend (template.yaml, DECISIONS D7): one websocket
// API, whose every request is answered by ws-backend's Lambdas. $connect, $disconnect,
// and $default — the wildcard every action falls through to, handed to the Router,
// which reads the action itself. Read from the template as text: nothing here deploys.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClientActionSchema } from 'tc-protocol';

const root = join(__dirname, '..', '..');
const template = readFileSync(join(root, 'template.yaml'), 'utf8');

/** The template's resources: name → the lines under it. */
function resources(): Map<string, string> {
  const section = template.slice(template.indexOf('\nResources:\n'), template.indexOf('\nOutputs:\n'));
  const found = new Map<string, string>();
  let current: string | undefined;
  for (const line of section.split('\n')) {
    const start = line.match(/^ {2}([A-Za-z0-9]+):\s*$/);
    if (start) {
      current = start[1]!;
      found.set(current, '');
    } else if (current && (line.startsWith('    ') || line.trim() === '' || line.trim().startsWith('#'))) {
      found.set(current, `${found.get(current)}${line}\n`);
    } else current = undefined;
  }
  return found;
}
const all = resources();
const ofType = (type: string) => [...all].filter(([, body]) => new RegExp(`^ {4}Type: ${type.replace(/:/g, ':')}\\s*$`, 'm').test(body));
const field = (body: string, name: string) => body.match(new RegExp(`^\\s+${name}: (.+)$`, 'm'))?.[1]?.trim();
/** The function an integration calls: `…functions/${Name.Arn}/invocations`. */
const functionOf = (integration: string) => field(all.get(integration)!, 'IntegrationUri')?.match(/\$\{(\w+)\.Arn\}/)?.[1];
const targetOf = (route: string) => field(route, 'Target')?.match(/integrations\/\$\{(\w+)\}/)?.[1];

describe('the API Gateway in front of ws-backend (D7)', () => {
  it('is one websocket API, choosing routes by the action a frame names', () => {
    const apis = ofType('AWS::ApiGatewayV2::Api');
    expect(apis).toHaveLength(1);
    expect(field(apis[0]![1], 'ProtocolType')).toBe('WEBSOCKET');
    expect(field(apis[0]![1], 'RouteSelectionExpression')).toBe("'$request.body.action'");
  });

  it('has three routes: $connect, $disconnect, and $default, the wildcard — none per action', () => {
    const keys = ofType('AWS::ApiGatewayV2::Route').map(([, body]) => field(body, 'RouteKey'));
    expect(keys.sort()).toEqual(['$connect', '$default', '$disconnect']);
  });

  it('sends every action to the Router Lambda: the wildcard is answered by ws-backend’s router', () => {
    const [, route] = ofType('AWS::ApiGatewayV2::Route').find(([, body]) => field(body, 'RouteKey') === '$default')!;
    const fn = functionOf(targetOf(route)!);
    expect(fn).toBe('RouterFunction');
    expect(field(all.get(fn!)!, 'Handler')).toBe('src/handlers/router.handler');
  });

  it('has the router handle, in code, every action a device may send — since no route names one', () => {
    const router = readFileSync(join(root, 'lambdas', 'src', 'core', 'router.ts'), 'utf8');
    const handled = [...router.matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]).sort();
    const actions = ClientActionSchema.options.map((option) => option.shape.action.value).sort();
    expect(handled).toEqual(actions);
  });

  it('checks who connects, on $connect, with the device authorizer', () => {
    const [, connect] = ofType('AWS::ApiGatewayV2::Route').find(([, body]) => field(body, 'RouteKey') === '$connect')!;
    expect(field(connect, 'AuthorizationType')).toBe('CUSTOM');
    expect(field(connect, 'AuthorizerId')).toBe('!Ref Authorizer');
    expect(functionOf(targetOf(connect)!)).toBe('ConnectFunction');
    const [, disconnect] = ofType('AWS::ApiGatewayV2::Route').find(([, body]) => field(body, 'RouteKey') === '$disconnect')!;
    expect(functionOf(targetOf(disconnect)!)).toBe('DisconnectFunction');
  });

  it('only ever calls ws-backend’s Lambdas: every integration a Lambda proxy, none straight to an AWS service', () => {
    const integrations = ofType('AWS::ApiGatewayV2::Integration');
    expect(integrations.length).toBe(3);
    for (const [name, body] of integrations) {
      expect({ name, type: field(body, 'IntegrationType') }).toEqual({ name, type: 'AWS_PROXY' });
      expect(field(body, 'IntegrationUri')).toMatch(/:lambda:path\/2015-03-31\/functions\//);
    }
    expect(template).not.toMatch(/RequestTemplates|TemplateSelectionExpression|dynamodb:action/);
  });

  it('has no other API: no REST API, nothing reading DynamoDB but the Lambdas', () => {
    expect(template).not.toMatch(/AWS::ApiGateway::|AWS::Serverless::Api|AWS::Serverless::HttpApi/);
    const apiTypes = [...template.matchAll(/Type: (AWS::ApiGatewayV2::\w+)/g)].map((m) => m[1]);
    expect(new Set(apiTypes)).toEqual(
      new Set(['AWS::ApiGatewayV2::Api', 'AWS::ApiGatewayV2::Authorizer', 'AWS::ApiGatewayV2::Integration', 'AWS::ApiGatewayV2::Route', 'AWS::ApiGatewayV2::Stage']),
    );
  });
});
