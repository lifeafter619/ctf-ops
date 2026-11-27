'use strict';
const { StdioClient } = require('../mcp-stdio-client.cjs');
const { ERROR_CODES, need, fault, validateArgs, validateCapabilities, validateSession, validatePage, sequence } = require('./contract-v1.cjs');

class ProviderClient {
  static async connect(command, args, options) {
    const client = new ProviderClient();
    client.transport = new StdioClient(command, args, options);
    try {
      await client.transport.initialize();
      const tools = await client.transport.tools();
      client.capabilities = await client.call('get_capabilities', {});
      validateCapabilities(client.capabilities, tools);
      return client;
    } catch (error) { await client.close(); throw error; }
  }
  async call(name, args) {
    validateArgs(name, args);
    try { return await this.transport.call(name, args); }
    catch (error) {
      let value;
      try {
        const result = error.toolResult;
        if (result?.content?.length === 1 && result.content[0].type === 'text') value = JSON.parse(result.content[0].text);
      } catch {}
      if (ERROR_CODES.has(value?.error?.code)) throw fault(value.error.code);
      // Discard the remote error payload even when a server returns an unknown code.
      throw new Error(error.message);
    }
  }
  async session(name, args) {
    const result = await this.call(name, args);
    validateSession(result, this.capabilities.providerId, args.sessionId);
    if (name === 'start_session') {
      need(result.workspace === args.workspace && result.title === args.title && result.mode === args.mode && result.status === 'idle' && result.turnId === null);
      need(sequence(result.cursor, this.capabilities.providerId, result.sessionId) === 1);
    }
    if (name === 'send_input') need(result.status === 'running');
    if (name === 'interrupt_session') need(result.status === 'interrupted' && result.turnId === args.turnId);
    return result;
  }
  start(args) { return this.session('start_session', args); }
  input(args) { return this.session('send_input', args); }
  interrupt(args) { return this.session('interrupt_session', args); }
  attach(sessionId) { return this.session('attach_session', { sessionId }); }
  resume(sessionId) { return this.session('resume_session', { sessionId }); }
  async observe(args) {
    const result = await this.call('observe_session', args);
    validatePage(result, args, this.capabilities.providerId);
    return result;
  }
  close() { return this.transport.close(); }
}
module.exports = { ProviderClient };
