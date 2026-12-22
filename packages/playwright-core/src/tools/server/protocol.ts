/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// The PlaySpan browser service protocol, version 1. This file is the single source of the contract:
// `protocol.v1.schema.json` is generated from `protocolSchemas` (see `utils/generate_playspan_protocol.js`),
// and clients such as CodeSpan vendor that JSON file. Requests are strict objects; responses and events
// are open objects, so a newer server can add fields without breaking an older client.

import * as z from 'zod';

export const protocolName = 'playspan.browser';
export const protocolVersion = 1;
export const supportedProtocolVersions = [1];

export const engineSchema = z.enum(['chromium', 'firefox', 'webkit']);
export type Engine = z.infer<typeof engineSchema>;

export const errorCodeSchema = z.enum([
  'unauthenticated',
  'forbidden',
  'not_found',
  'invalid_request',
  'protocol_mismatch',
  'backend_unavailable',
  'browser_missing',
  'display_unavailable',
  'engine_unsupported',
  'capability_unsupported',
  'website_blocked',
  'observe_only',
  'human_control',
  'private_mode',
  'session_paused',
  'stale_control',
  'stale_browser_generation',
  'profile_locked',
  'profile_not_found',
  'session_expired',
  'session_terminated',
  'browser_crashed',
  'context_closed',
  'tab_not_found',
  'ref_not_found',
  'timeout',
  'cancelled',
  'result_unknown',
  'resource_limit',
  'duplicate_request',
  'execution_error',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const errorSchema = z.object({
  code: errorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
  sideEffect: z.enum(['none', 'uncertain']).optional(),
});
export type ProtocolError = z.infer<typeof errorSchema>;

export const errorResponseSchema = z.object({ error: errorSchema });

const idSchema = z.string().min(1).max(200);
const labelSchema = z.string().max(500);

export const serverInfoSchema = z.object({
  protocol: z.object({
    name: z.literal(protocolName),
    current: z.number().int(),
    supported: z.array(z.number().int()),
  }),
  server: z.object({
    id: z.string(),
    name: z.string(),
    version: z.string(),
    location: z.string().optional(),
    startedAt: z.number(),
  }),
  engines: z.array(z.object({
    name: engineSchema,
    installed: z.boolean(),
    reason: z.string().optional(),
    features: z.object({
      screencast: z.boolean(),
      touch: z.boolean(),
      persistentProfiles: z.boolean(),
    }),
  })),
  features: z.array(z.string()),
  limits: z.object({
    maxSessions: z.number().int(),
    maxSessionsPerSubject: z.number().int(),
    idleTimeoutMs: z.number().int(),
    maxLifetimeMs: z.number().int(),
    waitingForHumanTimeoutMs: z.number().int(),
    maxUploadBytes: z.number().int(),
    commandDeadlineMs: z.number().int(),
    stream: z.object({
      maxFps: z.number().int(),
      quality: z.number().int(),
      maxWidth: z.number().int(),
      maxHeight: z.number().int(),
    }),
  }),
  capacity: z.object({
    activeSessions: z.number().int(),
    available: z.number().int(),
  }),
  health: z.object({
    status: z.enum(['ok', 'degraded', 'unavailable']),
    issues: z.array(z.object({ code: z.string(), message: z.string() })),
  }),
});
export type ServerInfo = z.infer<typeof serverInfoSchema>;

export const controllerSchema = z.enum(['agent', 'human', 'none']);
export type Controller = z.infer<typeof controllerSchema>;

export const controlStateSchema = z.object({
  controller: controllerSchema,
  generation: z.number().int(),
  paused: z.boolean(),
  private: z.boolean(),
  controllerConnected: z.boolean(),
  humanViewerId: z.string().optional(),
  // Where the person's control came from: a viewer that took control, or input at the browser window itself.
  humanSource: z.enum(['viewer', 'window']).optional(),
  waitingForHuman: z.object({ reason: z.string(), since: z.number() }).optional(),
});
export type ControlState = z.infer<typeof controlStateSchema>;

export const lifecycleSchema = z.enum(['creating', 'ready', 'recovering', 'terminating', 'terminated', 'failed']);
export type Lifecycle = z.infer<typeof lifecycleSchema>;

export const endReasonSchema = z.enum([
  'requested',
  'idle_timeout',
  'max_lifetime',
  'browser_crashed',
  'launch_failed',
  'worker_shutdown',
  'worker_restarted',
  // A headed browser stopped while nobody ended the session: the person closed its window (or it crashed).
  'browser_closed',
]);
export type EndReason = z.infer<typeof endReasonSchema>;

export const tabSummarySchema = z.object({
  tabId: z.string(),
  url: z.string(),
  title: z.string(),
  active: z.boolean(),
  // Who opened the tab: the agent, the person (at the window or in a viewer) or the page (a popup). A tab the
  // person opened becomes the agent's when the agent claims it.
  openedBy: z.enum(['agent', 'person', 'page']).optional(),
});
export type TabSummary = z.infer<typeof tabSummarySchema>;

export const sessionLabelsSchema = z.object({
  workspaceIdentity: labelSchema.optional(),
  remoteSessionId: labelSchema.optional(),
  agentSessionId: labelSchema.optional(),
  conversation: labelSchema.optional(),
}).strict();
export type SessionLabels = z.infer<typeof sessionLabelsSchema>;

export const sessionSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  engine: engineSchema,
  profile: z.object({
    mode: z.enum(['disposable', 'persistent']),
    id: z.string().optional(),
    name: z.string().optional(),
  }),
  labels: z.object({
    workspaceIdentity: z.string().optional(),
    remoteSessionId: z.string().optional(),
    agentSessionId: z.string().optional(),
    conversation: z.string().optional(),
  }),
  policy: z.object({ interaction: z.enum(['observe', 'interactive']) }),
  lifecycle: lifecycleSchema,
  endReason: endReasonSchema.optional(),
  browserGeneration: z.number().int(),
  control: controlStateSchema,
  viewers: z.number().int(),
  activity: z.enum(['idle', 'agent', 'human']),
  tabs: z.array(tabSummarySchema),
  createdAt: z.number(),
  lastActivityAt: z.number(),
  idleExpiresAt: z.number().optional(),
  expiresAt: z.number().optional(),
});
export type Session = z.infer<typeof sessionSchema>;

export const sessionListSchema = z.object({ sessions: z.array(sessionSchema) });

const viewportSchema = z.object({
  width: z.number().int().min(320).max(3840),
  height: z.number().int().min(320).max(2160),
}).strict();

export const createSessionRequestSchema = z.object({
  engine: engineSchema.optional(),
  profile: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('disposable') }).strict(),
    z.object({ mode: z.literal('persistent'), profileId: idSchema }).strict(),
  ]),
  name: labelSchema.optional(),
  labels: sessionLabelsSchema.optional(),
  viewport: viewportSchema.optional(),
  policy: z.object({ interaction: z.enum(['observe', 'interactive']) }).strict().optional(),
  idleTimeoutMs: z.number().int().positive().optional(),
  maxLifetimeMs: z.number().int().positive().optional(),
  // Shows the agent's pointer as an AI cursor in the page (default true).
  aiCursor: z.boolean().optional(),
}).strict();
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;

const mouseButtonSchema = z.enum(['left', 'right', 'middle']);
const keyModifierSchema = z.enum(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift']);
const pointSchema = z.object({ x: z.number(), y: z.number() }).strict();
const tabIdSchema = z.string().optional();
const timeoutSchema = z.number().int().positive().optional();

export const locatorOperationSchema = z.enum([
  'allTextContents',
  'click',
  'count',
  'dblclick',
  'fill',
  'getAttribute',
  'innerText',
  'isEnabled',
  'isVisible',
  'press',
  'selectOption',
  'setChecked',
  'textContent',
  'waitFor',
  'evaluate',
  'downloadMedia',
]);

const expressionKindSchema = z.enum(['string', 'function']);

// The restricted action list of a recording (the same list as CodeSpan's in-app browser recording).
const recordingDurationSchema = z.number().int().nonnegative().max(90_000);
const recordingSelectorSchema = z.string().trim().min(1).max(2_000);
export const recordingActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('wait'), durationMs: recordingDurationSchema }).strict(),
  z.object({ type: z.literal('click'), selector: recordingSelectorSchema.optional(), x: z.number().optional(), y: z.number().optional(), button: mouseButtonSchema.optional(), doubleClick: z.boolean().optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('type'), selector: recordingSelectorSchema, text: z.string().max(100_000), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('hover'), selector: recordingSelectorSchema.optional(), x: z.number().optional(), y: z.number().optional(), durationMs: recordingDurationSchema.optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('move'), x: z.number(), y: z.number(), durationMs: recordingDurationSchema.optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('scroll'), deltaX: z.number().optional(), deltaY: z.number(), durationMs: recordingDurationSchema.optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('scrollTo'), selector: recordingSelectorSchema.optional(), x: z.number().optional(), y: z.number().optional(), durationMs: recordingDurationSchema.optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('wheel'), deltaX: z.number().optional(), deltaY: z.number(), times: z.number().int().min(1).max(100).optional(), intervalMs: recordingDurationSchema.optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('drag'), path: z.array(pointSchema).min(2).max(200), durationMs: recordingDurationSchema.optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
  z.object({ type: z.literal('waitFor'), selector: recordingSelectorSchema, state: z.enum(['attached', 'detached', 'visible', 'hidden']).optional(), timeoutMs: z.number().int().positive().max(30_000).optional(), delayAfterMs: recordingDurationSchema.optional() }).strict(),
]);
export type RecordingAction = z.infer<typeof recordingActionSchema>;

export const recordingOptionsSchema = z.object({
  viewport: z.object({ width: z.number().int().min(320).max(3840), height: z.number().int().min(320).max(2160) }).strict().optional(),
  fps: z.number().int().min(1).max(60).optional(),
  jpegQuality: z.number().int().min(1).max(100).optional(),
  maxDurationMs: z.number().int().min(1_000).max(90_000).optional(),
  settleMs: recordingDurationSchema.optional(),
  showCursor: z.boolean().optional(),
  actions: z.array(recordingActionSchema).max(500).optional(),
}).strict();
export type RecordingOptions = z.infer<typeof recordingOptionsSchema>;

export const recordingJobSchema = z.object({
  id: z.string(),
  tabId: z.string(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  phase: z.enum(['preparing', 'capturing', 'finalizing', 'completed', 'failed', 'cancelled']),
  progress: z.number().min(0).max(1),
  startedAt: z.number(),
  updatedAt: z.number(),
  // Present when completed; the bytes are at GET /v1/sessions/:id/recordings/:recordingId.
  artifact: z.object({
    mimeType: z.literal('video/webm'),
    width: z.number().int(),
    height: z.number().int(),
    fps: z.number(),
    durationMs: z.number(),
    frameCount: z.number().int(),
    sizeBytes: z.number().int(),
  }).optional(),
  error: z.string().optional(),
});
export type RecordingJob = z.infer<typeof recordingJobSchema>;

export const playwrightActionSchema = z.discriminatedUnion('name', [
  z.object({ name: z.literal('domSnapshot') }).strict(),
  z.object({ name: z.literal('elementInfo'), x: z.number(), y: z.number(), includeNonInteractable: z.boolean().optional() }).strict(),
  z.object({ name: z.literal('elementScreenshot'), x: z.number(), y: z.number(), includeNonInteractable: z.boolean().optional() }).strict(),
  z.object({ name: z.literal('waitForLoadState'), state: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(), timeoutMs: timeoutSchema }).strict(),
  z.object({ name: z.literal('waitForURL'), url: z.string().min(1), waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional(), timeoutMs: timeoutSchema }).strict(),
  // Runs page JavaScript. The result must be JSON-serializable; private text is removed from it.
  z.object({ name: z.literal('evaluate'), expression: z.string().min(1).max(100_000), expressionKind: expressionKindSchema, arg: z.unknown().optional(), timeoutMs: timeoutSchema }).strict(),
  // Waits for the next download or file chooser of the tab; an unanswered file chooser is returned at once.
  // The value is {id} for a download and {id, isMultiple} for a file chooser.
  // download: {id}; filechooser: {id, isMultiple}; popup: {tabId} of the tab the page opened.
  z.object({ name: z.literal('waitForEvent'), event: z.enum(['download', 'filechooser', 'popup']), timeoutMs: z.number().int().positive().max(120_000).optional() }).strict(),
  // Answers a file chooser with files uploaded to this session.
  z.object({ name: z.literal('fileChooserSetFiles'), fileChooserId: z.string().min(1), uploadIds: z.array(idSchema).min(1).max(20), timeoutMs: timeoutSchema }).strict(),
  z.object({
    name: z.literal('locator'),
    selector: z.string().min(1),
    operation: locatorOperationSchema,
    value: z.unknown().optional(),
    attribute: z.string().min(1).optional(),
    checked: z.boolean().optional(),
    // fill with replace=false types after the current value instead of replacing it.
    replace: z.boolean().optional(),
    force: z.boolean().optional(),
    button: mouseButtonSchema.optional(),
    modifiers: z.array(keyModifierSchema).optional(),
    state: z.enum(['attached', 'detached', 'visible', 'hidden']).optional(),
    selections: z.array(z.object({ value: z.string().optional(), label: z.string().optional(), index: z.number().int().nonnegative().optional() }).strict()).min(1).optional(),
    // For the evaluate operation: the function receives the element and arg.
    expression: z.string().min(1).max(100_000).optional(),
    expressionKind: expressionKindSchema.optional(),
    arg: z.unknown().optional(),
    timeoutMs: timeoutSchema,
  }).strict(),
]);

// One low-level input event of an input list. Pointer, key and touch events are real browser input; a list runs in order
// as one agent command, and keys or buttons still held at its end are released.
const inputDurationSchema = z.number().int().nonnegative().max(30_000);
const inputKeySchema = z.string().min(1).max(100);
const inputTextSchema = z.string().max(100_000);
const clickCountSchema = z.number().int().min(1).max(3);
const inputStepsSchema = z.number().int().min(1).max(200);
const mouseMoveEventSchema = z.object({ type: z.literal('mouseMove'), x: z.number(), y: z.number(), steps: inputStepsSchema.optional(), durationMs: inputDurationSchema.optional() }).strict();
const mouseDownEventSchema = z.object({ type: z.literal('mouseDown'), button: mouseButtonSchema.optional(), clickCount: clickCountSchema.optional() }).strict();
const mouseUpEventSchema = z.object({ type: z.literal('mouseUp'), button: mouseButtonSchema.optional(), clickCount: clickCountSchema.optional() }).strict();
const clickEventSchema = z.object({ type: z.literal('click'), x: z.number(), y: z.number(), button: mouseButtonSchema.optional(), clickCount: clickCountSchema.optional(), delayMs: inputDurationSchema.optional() }).strict();
const wheelEventSchema = z.object({ type: z.literal('wheel'), deltaX: z.number().optional(), deltaY: z.number() }).strict();
const keyDownEventSchema = z.object({ type: z.literal('keyDown'), key: inputKeySchema }).strict();
const keyUpEventSchema = z.object({ type: z.literal('keyUp'), key: inputKeySchema }).strict();
const pressEventSchema = z.object({ type: z.literal('press'), key: inputKeySchema, delayMs: inputDurationSchema.optional() }).strict();
const typeEventSchema = z.object({ type: z.literal('type'), text: inputTextSchema, delayMs: z.number().int().nonnegative().max(1_000).optional() }).strict();
const insertTextEventSchema = z.object({ type: z.literal('insertText'), text: inputTextSchema }).strict();
const tapEventSchema = z.object({ type: z.literal('tap'), x: z.number(), y: z.number() }).strict();
const longPressEventSchema = z.object({ type: z.literal('longPress'), x: z.number(), y: z.number(), durationMs: inputDurationSchema.optional() }).strict();
const swipeEventSchema = z.object({ type: z.literal('swipe'), from: pointSchema, to: pointSchema, steps: inputStepsSchema.optional(), durationMs: inputDurationSchema.optional() }).strict();
const pinchEventSchema = z.object({ type: z.literal('pinch'), x: z.number(), y: z.number(), scale: z.number().min(0.1).max(10), steps: inputStepsSchema.optional(), durationMs: inputDurationSchema.optional() }).strict();
const waitEventSchema = z.object({ type: z.literal('wait'), durationMs: inputDurationSchema }).strict();
const dropFilesEventSchema = z.object({ type: z.literal('dropFiles'), x: z.number(), y: z.number(), uploadIds: z.array(idSchema).min(1).max(20) }).strict();
export const inputEventSchema = z.discriminatedUnion('type', [
  mouseMoveEventSchema,
  mouseDownEventSchema,
  mouseUpEventSchema,
  clickEventSchema,
  wheelEventSchema,
  keyDownEventSchema,
  keyUpEventSchema,
  pressEventSchema,
  typeEventSchema,
  insertTextEventSchema,
  tapEventSchema,
  longPressEventSchema,
  swipeEventSchema,
  pinchEventSchema,
  waitEventSchema,
  dropFilesEventSchema,
]);
// The events of an input list that reach a private display's window as OS-level input (no touch, no file drops).
export const windowInputEventSchema = z.discriminatedUnion('type', [
  mouseMoveEventSchema,
  mouseDownEventSchema,
  mouseUpEventSchema,
  clickEventSchema,
  wheelEventSchema,
  keyDownEventSchema,
  keyUpEventSchema,
  pressEventSchema,
  typeEventSchema,
  waitEventSchema,
]);
export type WindowInputEvent = z.infer<typeof windowInputEventSchema>;
export type InputEvent = z.infer<typeof inputEventSchema>;
export const maxInputEvents = 500;
export const maxInputDurationMs = 60_000;

// The permissions a client can grant (Playwright's names); camera, microphone and geolocation reach the person's
// devices only when the browser runs on the person's computer.
export const permissionSchema = z.enum(['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read', 'clipboard-write', 'midi', 'background-sync', 'ambient-light-sensor', 'accelerometer', 'gyroscope', 'magnetometer', 'payment-handler', 'storage-access', 'local-fonts']);

export const commandSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('navigate'), url: z.string().min(1), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('back'), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('forward'), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('reload'), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('snapshot'), maxElements: z.number().int().positive().optional(), includeHidden: z.boolean().optional(), tabId: tabIdSchema }).strict(),
  z.object({
    method: z.literal('click'),
    ref: z.string().min(1).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    button: mouseButtonSchema.optional(),
    doubleClick: z.boolean().optional(),
    modifiers: z.array(keyModifierSchema).optional(),
    tabId: tabIdSchema,
  }).strict(),
  z.object({ method: z.literal('fill'), ref: z.string().min(1), value: z.string(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('type'), ref: z.string().min(1).optional(), text: z.string(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('press'), key: z.string().min(1), ref: z.string().min(1).optional(), modifiers: z.array(keyModifierSchema).optional(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('cuaKeypress'), keys: z.array(z.string().min(1)).min(1), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('scroll'), ref: z.string().min(1).optional(), x: z.number().optional(), y: z.number().optional(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('cuaScroll'), x: z.number(), y: z.number(), scrollX: z.number(), scrollY: z.number(), modifiers: z.array(keyModifierSchema).optional(), tabId: tabIdSchema }).strict(),
  z.object({
    method: z.literal('screenshot'),
    ref: z.string().min(1).optional(),
    fullPage: z.boolean().optional(),
    clip: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).strict().optional(),
    tabId: tabIdSchema,
  }).strict(),
  z.object({ method: z.literal('getState'), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('hover'), ref: z.string().min(1).optional(), x: z.number().optional(), y: z.number().optional(), modifiers: z.array(keyModifierSchema).optional(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('select'), ref: z.string().min(1), values: z.array(z.string()).min(1), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('check'), ref: z.string().min(1), checked: z.boolean().optional(), tabId: tabIdSchema }).strict(),
  z.object({
    method: z.literal('drag'),
    fromRef: z.string().min(1).optional(),
    toRef: z.string().min(1).optional(),
    from: pointSchema.optional(),
    to: pointSchema.optional(),
    modifiers: z.array(keyModifierSchema).optional(),
    tabId: tabIdSchema,
  }).strict(),
  z.object({ method: z.literal('cuaDrag'), path: z.array(pointSchema).min(1), modifiers: z.array(keyModifierSchema).optional(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('elementInfo'), x: z.number(), y: z.number(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('getDialog'), tabId: tabIdSchema }).strict(),
  // An `auth` dialog is accepted with username and password; a `certificate` dialog is accepted to open the site anyway.
  z.object({ method: z.literal('handleDialog'), accept: z.boolean(), promptText: z.string().optional(), username: z.string().max(1_000).optional(), password: z.string().max(1_000).optional(), tabId: tabIdSchema }).strict(),
  z.object({
    method: z.literal('waitFor'),
    selector: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    textGone: z.string().min(1).optional(),
    timeoutMs: timeoutSchema,
    tabId: tabIdSchema,
  }).strict(),
  z.object({ method: z.literal('playwright'), action: playwrightActionSchema, tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('playwrightWaitForTimeout'), timeoutMs: z.number().int().nonnegative(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('browserViewportSet'), width: z.number().int().min(320).max(3840), height: z.number().int().min(320).max(2160), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('browserViewportReset'), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('activateTab'), tabId: z.string().min(1) }).strict(),
  z.object({ method: z.literal('newTab') }).strict(),
  z.object({ method: z.literal('close'), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('list') }).strict(),
  z.object({ method: z.literal('downloads') }).strict(),
  z.object({ method: z.literal('setInputFiles'), ref: z.string().min(1), uploadIds: z.array(idSchema).min(1).max(20), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('evaluate'), expression: z.string().min(1).max(100_000), tabId: tabIdSchema }).strict(),
  // Scrolls from the centre of a snapshot ref (nodeId), or from the centre of the viewport.
  z.object({ method: z.literal('domCuaScroll'), nodeId: z.string().min(1).optional(), scrollX: z.number(), scrollY: z.number(), tabId: tabIdSchema }).strict(),
  // Hands a tab the person opened to the agent.
  z.object({ method: z.literal('claimTab'), tabId: z.string().min(1) }).strict(),
  z.object({ method: z.literal('recordingStart'), options: recordingOptionsSchema.optional(), tabId: tabIdSchema }).strict(),
  z.object({ method: z.literal('recordingStatus'), recordingId: z.string().min(1) }).strict(),
  z.object({ method: z.literal('recordingCancel'), recordingId: z.string().min(1) }).strict(),
  z.object({ method: z.literal('setAiCursor'), visible: z.boolean() }).strict(),
  // Runs an input list as a person gives input; see inputEventSchema.
  z.object({ method: z.literal('input'), events: z.array(inputEventSchema).min(1).max(maxInputEvents), tabId: tabIdSchema }).strict(),
  // The agent's own clipboard in this session; the system clipboard is never read or written.
  z.object({ method: z.literal('clipboardRead') }).strict(),
  z.object({ method: z.literal('clipboardWrite'), text: z.string().max(1_000_000) }).strict(),
  // The tab printed to PDF (Chromium), returned as bytes.
  z.object({ method: z.literal('pdf'), landscape: z.boolean().optional(), printBackground: z.boolean().optional(), format: z.enum(['A3', 'A4', 'A5', 'Legal', 'Letter', 'Tabloid']).optional(), scale: z.number().min(0.1).max(2).optional(), pageRanges: z.string().max(200).optional(), tabId: tabIdSchema }).strict(),
  // Browser permissions of the session, for every origin or one.
  z.object({ method: z.literal('grantPermissions'), permissions: z.array(permissionSchema).min(1).max(20), origin: z.string().url().optional() }).strict(),
  z.object({ method: z.literal('clearPermissions') }).strict(),
  // Window-level control, only for a session with its own private display (option --private-displays).
  z.object({ method: z.literal('windowScreenshot') }).strict(),
  z.object({ method: z.literal('windowInput'), events: z.array(windowInputEventSchema).min(1).max(maxInputEvents) }).strict(),
  z.object({ method: z.literal('browserShortcut'), name: z.enum(['zoomIn', 'zoomOut', 'zoomReset', 'find', 'back', 'forward', 'reload']) }).strict(),
]);
export type Command = z.infer<typeof commandSchema>;
export type CommandMethod = Command['method'];

export const commandRequestSchema = z.object({
  requestId: idSchema,
  command: commandSchema,
  controlGeneration: z.number().int().nonnegative(),
  browserGeneration: z.number().int().nonnegative(),
  deadlineMs: z.number().int().positive().max(600_000).optional(),
  turnId: labelSchema.optional(),
}).strict();
export type CommandRequest = z.infer<typeof commandRequestSchema>;

export const pageStateSchema = z.object({
  url: z.string(),
  title: z.string(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  scrollX: z.number().optional(),
  scrollY: z.number().optional(),
  viewportWidth: z.number().optional(),
  viewportHeight: z.number().optional(),
});

export const snapshotElementSchema = z.object({
  ref: z.string(),
  tag: z.string(),
  role: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  value: z.string().optional(),
  disabled: z.boolean().optional(),
  checked: z.boolean().optional(),
  selector: z.string(),
  xpath: z.string(),
  rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  inViewport: z.boolean(),
  parentRef: z.string().optional(),
  framePath: z.string().optional(),
  attributes: z.record(z.string(), z.string()).optional(),
});

export const snapshotSchema = z.object({
  url: z.string(),
  title: z.string(),
  dom: z.array(z.object({
    tag: z.string(),
    depth: z.number().int(),
    inViewport: z.boolean(),
    ref: z.string().optional(),
    role: z.string().optional(),
    name: z.string().optional(),
    text: z.string().optional(),
    attributes: z.record(z.string(), z.string()).optional(),
  })).optional(),
  domTruncated: z.boolean().optional(),
  elements: z.array(snapshotElementSchema),
  truncated: z.boolean(),
});

export const downloadSchema = z.object({
  id: z.string(),
  tabId: z.string().optional(),
  suggestedFilename: z.string(),
  url: z.string(),
  state: z.enum(['in_progress', 'completed', 'failed', 'cancelled']),
  sizeBytes: z.number().int().optional(),
  error: z.string().optional(),
});
export type Download = z.infer<typeof downloadSchema>;

export const commandResultSchema = z.object({
  ok: z.boolean(),
  state: pageStateSchema.optional(),
  snapshot: snapshotSchema.optional(),
  image: z.object({ base64: z.string(), mimeType: z.literal('image/png') }).optional(),
  tabs: z.array(tabSummarySchema).optional(),
  tab: tabSummarySchema.optional(),
  value: z.unknown().optional(),
  element: snapshotElementSchema.optional(),
  dialog: z.object({ type: z.enum(['alert', 'confirm', 'prompt', 'beforeunload', 'auth', 'certificate']), message: z.string(), defaultPrompt: z.string().optional(), url: z.string().optional() }).nullable().optional(),
  pdf: z.object({ base64: z.string(), sizeBytes: z.number().int() }).optional(),
  downloads: z.array(downloadSchema).optional(),
  recording: recordingJobSchema.optional(),
  error: errorSchema.optional(),
  tabId: z.string().optional(),
  openTabIds: z.array(z.string()),
  control: controlStateSchema,
  browserGeneration: z.number().int(),
  elapsedMs: z.number(),
});
export type CommandResult = z.infer<typeof commandResultSchema>;

export const controlActionSchema = z.enum(['take', 'return', 'pause', 'resume', 'enter-private', 'exit-private', 'request-human', 'release-human']);
export type ControlAction = z.infer<typeof controlActionSchema>;

export const controlRequestSchema = z.object({
  action: controlActionSchema,
  expectedGeneration: z.number().int().nonnegative().optional(),
  viewerId: idSchema.optional(),
  reason: labelSchema.optional(),
}).strict();
export type ControlRequest = z.infer<typeof controlRequestSchema>;

export const eventTypeSchema = z.enum(['lifecycle', 'control', 'tabs', 'navigation', 'dialog', 'download', 'viewer', 'browser']);

export const sessionEventSchema = z.object({
  seq: z.number().int(),
  at: z.number(),
  sessionId: z.string(),
  type: eventTypeSchema,
  data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
export type SessionEvent = z.infer<typeof sessionEventSchema>;

export const eventsResponseSchema = z.object({
  events: z.array(sessionEventSchema),
  nextSeq: z.number().int(),
  truncated: z.boolean(),
});

export const profileSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  engine: engineSchema,
  workspaceIdentity: z.string().optional(),
  createdAt: z.number(),
  lastUsedAt: z.number().optional(),
  expiresAt: z.number().optional(),
  sizeBytes: z.number().int(),
  inUse: z.boolean(),
  sessionId: z.string().optional(),
});
export type Profile = z.infer<typeof profileSchema>;

export const profileListSchema = z.object({ profiles: z.array(profileSchema) });

export const createProfileRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
  engine: engineSchema.optional(),
  workspaceIdentity: labelSchema.optional(),
  expiresAt: z.number().optional(),
}).strict();

export const updateProfileRequestSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(500).optional(),
}).strict();

export const clearProfileRequestSchema = z.object({
  sites: z.array(z.string().min(1).max(253)).max(100).optional(),
}).strict();

export const downloadListSchema = z.object({ downloads: z.array(downloadSchema) });

export const uploadResponseSchema = z.object({
  uploadId: z.string(),
  name: z.string(),
  sizeBytes: z.number().int(),
});

export const diagnosticsSchema = z.object({
  server: z.object({ id: z.string(), version: z.string(), uptimeMs: z.number(), rssBytes: z.number(), heapUsedBytes: z.number() }),
  sessions: z.array(z.object({
    id: z.string(),
    engine: engineSchema,
    lifecycle: lifecycleSchema,
    controller: controllerSchema,
    private: z.boolean(),
    viewers: z.number().int(),
    tabs: z.number().int(),
    browserGeneration: z.number().int(),
    commands: z.number().int(),
    commandErrors: z.number().int(),
    framesSent: z.number().int(),
    framesDropped: z.number().int(),
    createdAt: z.number(),
  })),
  counters: z.record(z.string(), z.number()),
  recent: z.array(z.object({ at: z.number(), level: z.enum(['info', 'warn', 'error']), code: z.string(), sessionId: z.string().optional() })),
});

// Viewer WebSocket messages. Frames are binary messages: a 4-byte big-endian header length, a UTF-8 JSON
// header (`frameHeaderSchema`) and the JPEG bytes. Every other message is a JSON text message.
export const frameHeaderSchema = z.object({
  seq: z.number().int(),
  tabId: z.string(),
  viewportWidth: z.number(),
  viewportHeight: z.number(),
  format: z.literal('jpeg'),
});

export const viewerInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('mouse'),
    action: z.enum(['move', 'down', 'up', 'click', 'wheel']),
    x: z.number(),
    y: z.number(),
    button: mouseButtonSchema.optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
  }).strict(),
  z.object({ kind: z.literal('key'), action: z.enum(['down', 'up', 'press']), key: z.string().min(1).max(50) }).strict(),
  z.object({ kind: z.literal('text'), text: z.string().min(1).max(10_000) }).strict(),
  z.object({ kind: z.literal('touch'), action: z.enum(['tap', 'longpress']), x: z.number(), y: z.number() }).strict(),
]);
export type ViewerInput = z.infer<typeof viewerInputSchema>;

export const viewerClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input'), generation: z.number().int().nonnegative(), input: viewerInputSchema }).strict(),
  z.object({
    type: z.literal('stream'),
    visible: z.boolean().optional(),
    maxFps: z.number().int().min(1).max(60).optional(),
    quality: z.number().int().min(10).max(95).optional(),
    maxWidth: z.number().int().min(160).max(3840).optional(),
    maxHeight: z.number().int().min(160).max(2160).optional(),
  }).strict(),
  z.object({ type: z.literal('tab'), action: z.enum(['select', 'new', 'close']), tabId: z.string().optional() }).strict(),
  z.object({ type: z.literal('navigate'), generation: z.number().int().nonnegative(), action: z.enum(['goto', 'back', 'forward', 'reload']), url: z.string().max(8192).optional() }).strict(),
  z.object({ type: z.literal('ping'), at: z.number().optional() }).strict(),
  // Answers a file chooser the page opened, with files the person uploaded to this session first.
  z.object({ type: z.literal('files'), generation: z.number().int().nonnegative(), tabId: z.string(), uploadIds: z.array(idSchema).max(20) }).strict(),
]);
export type ViewerClientMessage = z.infer<typeof viewerClientMessageSchema>;

export const viewerServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), viewerId: z.string(), protocol: z.number().int(), session: sessionSchema, stream: z.object({ maxFps: z.number().int(), quality: z.number().int() }) }),
  z.object({ type: z.literal('session'), session: sessionSchema }),
  z.object({ type: z.literal('stream-state'), state: z.enum(['active', 'suspended-private', 'suspended-hidden', 'no-page']) }),
  z.object({ type: z.literal('input-rejected'), error: errorSchema }),
  z.object({ type: z.literal('pong'), at: z.number().optional() }),
  z.object({ type: z.literal('file-chooser'), tabId: z.string(), multiple: z.boolean() }),
  // The file chooser was answered (by the agent or another viewer); a viewer stops asking for a file.
  z.object({ type: z.literal('file-chooser-done'), tabId: z.string() }),
  z.object({ type: z.literal('error'), error: errorSchema }),
]);
export type ViewerServerMessage = z.infer<typeof viewerServerMessageSchema>;

// The root of the generated JSON Schema: one definition per message so clients can validate each one.
export const protocolSchemas = {
  Error: errorSchema,
  ErrorResponse: errorResponseSchema,
  ServerInfo: serverInfoSchema,
  ControlState: controlStateSchema,
  Session: sessionSchema,
  SessionList: sessionListSchema,
  CreateSessionRequest: createSessionRequestSchema,
  Command: commandSchema,
  CommandRequest: commandRequestSchema,
  CommandResult: commandResultSchema,
  ControlRequest: controlRequestSchema,
  SessionEvent: sessionEventSchema,
  EventsResponse: eventsResponseSchema,
  Profile: profileSchema,
  ProfileList: profileListSchema,
  CreateProfileRequest: createProfileRequestSchema,
  UpdateProfileRequest: updateProfileRequestSchema,
  ClearProfileRequest: clearProfileRequestSchema,
  UploadResponse: uploadResponseSchema,
  DownloadList: downloadListSchema,
  Diagnostics: diagnosticsSchema,
  FrameHeader: frameHeaderSchema,
  ViewerClientMessage: viewerClientMessageSchema,
  ViewerServerMessage: viewerServerMessageSchema,
};

export function protocolJSONSchema(): Record<string, unknown> {
  const definitions: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(protocolSchemas)) {
    const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
    delete json['$schema'];
    definitions[name] = json;
  }
  return {
    '$schema': 'https://json-schema.org/draft/2020-12/schema',
    '$id': `https://github.com/AGSQ11/playspan/protocol/${protocolName}.v${protocolVersion}.schema.json`,
    'title': `PlaySpan browser service protocol v${protocolVersion}`,
    'x-protocol': { name: protocolName, version: protocolVersion },
    '$defs': definitions,
  };
}
