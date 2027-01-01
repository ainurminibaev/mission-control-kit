import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createNativeAppContext,
  dispatchLayoutChanged,
  extractThreadListComponent,
  installUseAppContextBridge,
  normalizePlugin1ListProps,
} from '../lib/native-list-adapter.ts';

test('normalizes undefined scrollElement and isCompactViewport to null for plugin.1 list', () => {
  assert.deepEqual(normalizePlugin1ListProps({}), {
    activeThreadId: null,
    isCompactViewport: null,
    scrollElement: null,
  });
  const el = { clientHeight: 400 };
  assert.deepEqual(
    normalizePlugin1ListProps({
      activeThreadId: 'thr_1',
      isCompactViewport: false,
      experimental_scrollElement: el,
    }),
    {
      activeThreadId: 'thr_1',
      isCompactViewport: false,
      experimental_scrollElement: el,
      scrollElement: el,
    },
  );
});

test('extracts component from V1 definePluginApp bundle format (BB <= 0.52.0)', () => {
  const FakeList = () => null;
  const setups = new Map();
  const marker = Object.freeze({ __bbPluginApp: true, setup() {} });
  setups.set(marker, (app) => {
    app.slots.experimental_threadAction({ id: 'move' });
    app.slots.experimental_threadList({ id: 'thread-list', component: FakeList });
  });

  const extracted = extractThreadListComponent(marker, setups);
  assert.equal(extracted.format, 'v1');
  assert.equal(extracted.component, FakeList);
});

test('extracts component from plugin.1 apply() bundle format (BB >= 0.52.1)', () => {
  const FakeList = () => null;
  const descriptor = Object.freeze({
    __bbPluginApp: true,
    apiVersion: 'plugin.1',
    runtime: 'app',
    inject: [],
    provides: [],
    apply(ctx) {
      ctx.threadsView.list.add({
        id: 'thread-list',
        title: 'Thread list',
        component: FakeList,
      });
      ctx.threadsView.action.add({ id: 'move', title: 'Move to section' });
    },
    setup() {
      throw new Error('setup should not be called for plugin.1');
    },
  });

  const extracted = extractThreadListComponent(descriptor, new Map());
  assert.equal(extracted.format, 'plugin.1');
  assert.equal(extracted.component, FakeList);
});

test('reports clear errors for unknown formats and missing registrations', () => {
  assert.throws(
    () => extractThreadListComponent({ unexpected: true }, new Map()),
    /Unsupported bb thread list bundle format/,
  );

  const emptyPlugin1 = Object.freeze({
    __bbPluginApp: true,
    apply(ctx) {
      ctx.threadsView.action.add({ id: 'move' });
    },
  });
  assert.throws(
    () => extractThreadListComponent(emptyPlugin1, new Map()),
    /did not register a list via threadsView\.list\.add/,
  );

  const v1Marker = {};
  const emptyV1 = new Map([[v1Marker, (app) => app.slots.other()]]);
  assert.throws(
    () => extractThreadListComponent(v1Marker, emptyV1),
    /did not register a list/,
  );
});

test('installUseAppContextBridge is idempotent and isolates override to Provider', () => {
  let activeContextValue = null;
  let originalCalls = 0;
  const fakeReact = {
    createContext(defaultValue) {
      activeContextValue = defaultValue;
      return { Provider: Symbol('Provider') };
    },
    useContext() {
      return activeContextValue;
    },
  };
  const realContext = { pluginId: 'other-plugin' };
  const runtime = {
    react: fakeReact,
    useAppContext() {
      originalCalls++;
      return realContext;
    },
  };

  const bridge1 = installUseAppContextBridge(runtime);
  const bridge2 = installUseAppContextBridge(runtime);
  assert.equal(bridge1, bridge2);

  // Outside Provider: returns BB's real context untouched.
  assert.equal(runtime.useAppContext(), realContext);
  assert.equal(originalCalls, 1);

  // Inside Provider: returns override, still invokes original hook once.
  const override = { service: () => ({}), on: () => () => {} };
  activeContextValue = override;
  assert.equal(runtime.useAppContext(), override);
  assert.equal(originalCalls, 2);
});

test('createNativeAppContext bridges thread-list/layout query, mutations, and realtime events', async () => {
  const rpcCalls = [];
  const refs = {
    current: {
      sdk: {},
      navigate: {},
      rpc: {
        async call(method, input) {
          rpcCalls.push([method, input]);
          if (method === 'listPreferences') {
            return { preferences: { organizationMode: 'project' } };
          }
          return { key: input.key, value: input.value };
        },
      },
    },
  };
  const listenersRef = { current: new Map() };
  const ctx = createNativeAppContext(refs, listenersRef);

  const layout1 = ctx.service({ id: 'thread-list/layout' });
  const layout2 = ctx.service({ id: 'thread-list/layout' });
  assert.equal(layout1, layout2, 'service adapter identity must stay stable');

  const query = layout1.current();
  assert.equal(query.getSnapshot().status, 'loading');
  let notified = 0;
  const unsub = query.subscribe(() => {
    notified++;
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(notified, 1);
  assert.deepEqual(query.getSnapshot(), {
    status: 'ready',
    data: { preferences: { organizationMode: 'project' } },
  });
  unsub();

  await layout1.set({ key: 'organizationMode', value: 'chronological' });
  await layout1.reset({ key: 'organizationMode' });
  assert.deepEqual(rpcCalls, [
    ['listPreferences', null],
    ['setPreference', { key: 'organizationMode', value: 'chronological' }],
    ['resetPreference', { key: 'organizationMode' }],
  ]);

  const received = [];
  const off = ctx.on('thread-list/layout/changed', (payload) => received.push(payload));
  dispatchLayoutChanged(listenersRef, { key: 'collapsedThreads', value: ['thr_1'] });
  assert.deepEqual(received, [{ key: 'collapsedThreads', value: ['thr_1'] }]);
  off();
  dispatchLayoutChanged(listenersRef, { key: 'collapsedThreads', value: ['thr_2'] });
  assert.equal(received.length, 1);
});

test('createNativeAppContext translates @bb/* service calls to V1 SDK and navigate shapes', async () => {
  const calls = [];
  const refs = {
    current: {
      sdk: {
        threads: {
          update: (arg) => calls.push(['threads.update', arg]),
          pin: (arg) => calls.push(['threads.pin', arg]),
          unpin: (arg) => calls.push(['threads.unpin', arg]),
          reorderPinned: (arg) => calls.push(['threads.reorderPinned', arg]),
          experimental_listAncestors: (arg) => calls.push(['threads.ancestors', arg]),
        },
        threadSections: {
          create: (arg) => calls.push(['sections.create', arg]),
          update: (arg) => calls.push(['sections.update', arg]),
          delete: (arg) => calls.push(['sections.delete', arg]),
        },
        projects: {
          update: (arg) => calls.push(['projects.update', arg]),
          delete: (arg) => calls.push(['projects.delete', arg]),
        },
        environments: {
          update: (arg) => calls.push(['environments.update', arg]),
        },
        hosts: {
          update: (arg) => calls.push(['hosts.update', arg]),
        },
      },
      navigate: {
        toCompose: (arg) => calls.push(['nav.toCompose', arg]),
        toThread: (id, opts) => calls.push(['nav.toThread', id, opts]),
        experimental_threadHref: (id) => `/threads/${id}`,
      },
      rpc: { call: async () => ({}) },
    },
  };
  const ctx = createNativeAppContext(refs, { current: new Map() });

  ctx.service({ id: '@bb/threads' }).update('thr_1', { title: 'New' });
  ctx.service({ id: '@bb/threads' }).pin('thr_1');
  ctx.service({ id: '@bb/threads' }).unpin('thr_1');
  ctx.service({ id: '@bb/threads' }).reorderPinned('thr_1', { previousThreadId: null, nextThreadId: 'thr_2' });
  ctx.service({ id: '@bb/threads' }).relationships.ancestors({ threadIds: ['thr_1'] });
  ctx.service({ id: '@bb/thread-sections' }).create({ name: 'Work' });
  ctx.service({ id: '@bb/projects' }).update('proj_1', { name: 'Alpha' });
  ctx.service({ id: '@bb/projects' }).delete('proj_1');
  ctx.service({ id: '@bb/environments' }).update('env_1', { name: 'Main' });
  ctx.service({ id: '@bb/hosts' }).update('host_1', { name: 'Tru' });
  ctx.service({ id: '@bb/composer' }).open({ projectId: 'proj_1', replacePrompt: true });
  ctx.service({ id: '@bb/navigate' }).toThread('thr_1', { split: true });
  assert.equal(ctx.service({ id: '@bb/navigate' }).threadHref('thr_1'), '/threads/thr_1');
  assert.deepEqual(ctx.service({ id: '@bb/unknown-future' }), {});

  assert.deepEqual(calls, [
    ['threads.update', { threadId: 'thr_1', title: 'New' }],
    ['threads.pin', { threadId: 'thr_1' }],
    ['threads.unpin', { threadId: 'thr_1' }],
    ['threads.reorderPinned', { threadId: 'thr_1', previousThreadId: null, nextThreadId: 'thr_2' }],
    ['threads.ancestors', { threadIds: ['thr_1'] }],
    ['sections.create', { name: 'Work' }],
    ['projects.update', { projectId: 'proj_1', name: 'Alpha' }],
    ['projects.delete', { projectId: 'proj_1' }],
    ['environments.update', { environmentId: 'env_1', name: 'Main' }],
    ['hosts.update', { hostId: 'host_1', name: 'Tru' }],
    ['nav.toCompose', { projectId: 'proj_1', experimental_replacePrompt: true }],
    ['nav.toThread', 'thr_1', { split: true }],
  ]);
});

test('createNativeAppContext accepts core service ids without the @bb/ prefix (BB 0.52.1)', () => {
  const calls = [];
  const record = (name) => (...args) => { calls.push([name, ...args]); };
  const ctx = createNativeAppContext({ current: {
    sdk: {
      threads: { pin: record('pin') },
      threadSections: { create: record('createSection') },
      projects: { update: record('updateProject') },
      environments: { update: record('updateEnvironment') },
      hosts: { update: record('updateHost') },
    },
    navigate: { toCompose: record('toCompose'), toThread: record('toThread') },
  } }, { current: new Map() });

  const open = { projectId: 'proj_1', placement: { sectionId: null, pinned: false }, focusPrompt: true };
  ctx.service({ id: 'composer' }).open(open);
  ctx.service({ id: 'navigate' }).toThread('thr_1', { split: true });
  ctx.service({ id: 'threads' }).pin('thr_1');
  ctx.service({ id: 'thread-sections' }).create({ name: 'Work' });
  ctx.service({ id: 'projects' }).update('proj_1', { name: 'A' });
  ctx.service({ id: 'environments' }).update('env_1', { name: 'B' });
  ctx.service({ id: 'hosts' }).update('host_1', { name: 'C' });
  assert.deepEqual(calls, [
    ['toCompose', open],
    ['toThread', 'thr_1', { split: true }],
    ['pin', { threadId: 'thr_1' }],
    ['createSection', { name: 'Work' }],
    ['updateProject', { projectId: 'proj_1', name: 'A' }],
    ['updateEnvironment', { environmentId: 'env_1', name: 'B' }],
    ['updateHost', { hostId: 'host_1', name: 'C' }],
  ]);
});
