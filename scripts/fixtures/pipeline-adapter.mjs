export function describeConfig(options) {
  return {
    targets: [{ role: 'source', label: 'Source', value: options.label }],
    bindings: [{ label: 'Origin', value: options.origin }],
    optionSchema: [
      { key: 'label', label: 'Source label', type: 'string' },
      { key: 'tags', label: 'Tags', type: 'stringList' },
      { key: 'origin', label: 'Origin', type: 'string', affectsIdentity: true },
    ],
    optionValues: options,
  };
}

export async function createAdapter(options, { fetch, credential }) {
  const key = await credential(options.credential);
  const issuePath = '/issues';
  async function request(path, { method = 'GET', body } = {}) {
    return fetch(options.origin + path, {
      method, headers: { Authorization: 'Bearer ' + key }, body: body && JSON.stringify(body),
    });
  }
  async function read(response) {
    if (!response.ok) throw new Error('Fixture API HTTP ' + response.status);
    return response.status === 204 ? undefined : response.json();
  }
  async function register(path, body, recovering = true) {
    const lookup = async () => {
      const result = await request(path + '/' + body.id);
      return result.status === 404 ? undefined : read(result);
    };
    const existing = recovering ? await lookup() : undefined;
    if (existing) return existing;
    const response = await request(path, { method: 'POST', body });
    return response.status === 409 ? lookup() : read(response);
  }
  const tracker = {
    async getItem(id) { return { item: await read(await request(issuePath + '/' + id)) }; },
    createItem(body, id) { return register(issuePath, { ...body, id }); },
    async uploadAttachment(_, { idempotencyKey }) { return { fileId: idempotencyKey }; },
    appendComment(id, text, key) { return register(issuePath + '/' + id + '/comments', { id: key, text }); },
    async transitionStage(id, stage, { blockedReason }) {
      const path = issuePath + '/' + id;
      await tracker.getItem(id);
      await read(await request(path, { method: 'PATCH', body: { stage, blockedReason } }));
      return { applied: true };
    },
  };
  return {
    identity: options.origin,
    source: options.label,
    tracker,
    issueLink: (id) => options.origin + issuePath + '/' + id,
    async poll() { return { messages: (await read(await request('/inbox/messages'))).items }; },
    async readAttachment(ref) {
      if (ref !== '/inbox/assets/example-image') throw new Error('Invalid fixture attachment');
      const response = await request(ref);
      return { mime: response.headers.get('content-type'), bytes: new Uint8Array(await response.arrayBuffer()) };
    },
    async planIssue({ batch, triage }) {
      const { items } = await read(await request(issuePath));
      const match = items.find(({ title }) => title === triage.title);
      return { action: match ? 'append' : 'create', issueId: match?.id, body: { id: batch.id, title: triage.title } };
    },
    async applyIssue(plan, { recovering }) {
      if (plan.action === 'append') {
        await register(issuePath + '/' + plan.issueId + '/comments', plan.body, recovering);
        return { id: plan.issueId };
      }
      return register(issuePath, plan.body, recovering);
    },
  };
}
