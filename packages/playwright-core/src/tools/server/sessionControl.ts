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

import { PlaySpanError } from './errors';

import type { ControlAction, ControlState } from './protocol';

// The control state of one session. The session is the only writer; every change that moves authority
// (who may act) increments `generation`, so a command or an input issued under an older generation is refused.
//
//   controller: agent ──take──► human ──return──► agent
//   controller: agent ──pause──► none(paused) ──resume──► agent
//   controller: agent ──request-human──► none(paused, waitingForHuman) ──take──► human
//   controller: agent | none ──input at the browser window──► human (humanSource=window, no viewer)
//   private: only while controller is human; set and cleared by the controlling viewer; cleared by return.
//   A controller disconnect sets controllerConnected=false and changes nothing else: control never moves to
//   the agent without an explicit return.

export type ControlTransition = {
  action: ControlAction;
  expectedGeneration?: number;
  viewerId?: string;
  reason?: string;
  // True when the viewer named in the request is attached to the session and belongs to the caller.
  viewerAttached: boolean;
  now: number;
};

export type ControlChange = {
  state: ControlState;
  // True when the agent loses the right to act (its in-flight commands must be cancelled).
  fencesAgent: boolean;
  changed: boolean;
};

export function initialControlState(): ControlState {
  return { controller: 'agent', generation: 1, paused: false, private: false, controllerConnected: true };
}

function requireGeneration(state: ControlState, expected: number | undefined) {
  if (expected === undefined)
    throw new PlaySpanError('invalid_request', 'This action needs expectedGeneration');
  if (expected !== state.generation)
    throw new PlaySpanError('stale_control', `Control changed (generation ${state.generation}); read the session state and try again`);
}

function requireController(state: ControlState, viewerId: string | undefined) {
  if (state.controller !== 'human' || !viewerId || state.humanViewerId !== viewerId)
    throw new PlaySpanError('forbidden', 'Only the viewer that has control can do this');
}

export function applyControlTransition(current: ControlState, transition: ControlTransition): ControlChange {
  const state: ControlState = { ...current, ...(current.waitingForHuman ? { waitingForHuman: { ...current.waitingForHuman } } : {}) };
  const bump = () => {
    state.generation += 1;
  };
  switch (transition.action) {
    case 'take': {
      requireGeneration(current, transition.expectedGeneration);
      if (!transition.viewerId || !transition.viewerAttached)
        throw new PlaySpanError('invalid_request', 'Take control needs a viewer that is attached to the session');
      const fencesAgent = current.controller === 'agent';
      state.controller = 'human';
      state.humanViewerId = transition.viewerId;
      state.humanSource = 'viewer';
      state.controllerConnected = true;
      state.paused = false;
      // A new controller starts outside private mode; private mode belonged to the previous viewer.
      state.private = false;
      delete state.waitingForHuman;
      bump();
      return { state, fencesAgent, changed: true };
    }
    case 'return': {
      requireGeneration(current, transition.expectedGeneration);
      if (current.controller === 'agent')
        throw new PlaySpanError('invalid_request', 'The agent already has control');
      state.controller = 'agent';
      state.private = false;
      state.paused = false;
      state.controllerConnected = true;
      delete state.humanViewerId;
      delete state.humanSource;
      delete state.waitingForHuman;
      bump();
      return { state, fencesAgent: false, changed: true };
    }
    case 'pause': {
      if (current.controller !== 'agent')
        return { state, fencesAgent: false, changed: false };
      state.controller = 'none';
      state.paused = true;
      bump();
      return { state, fencesAgent: true, changed: true };
    }
    case 'resume': {
      if (current.controller !== 'none')
        throw new PlaySpanError('invalid_request', current.controller === 'human' ? 'A person has control; use return instead' : 'The session is not paused');
      state.controller = 'agent';
      state.paused = false;
      delete state.waitingForHuman;
      bump();
      return { state, fencesAgent: false, changed: true };
    }
    case 'enter-private': {
      requireController(current, transition.viewerId);
      if (current.private)
        return { state, fencesAgent: false, changed: false };
      state.private = true;
      return { state, fencesAgent: false, changed: true };
    }
    case 'exit-private': {
      requireController(current, transition.viewerId);
      if (!current.private)
        return { state, fencesAgent: false, changed: false };
      state.private = false;
      return { state, fencesAgent: false, changed: true };
    }
    case 'request-human': {
      if (current.controller !== 'agent')
        throw new PlaySpanError(current.controller === 'human' ? 'human_control' : 'session_paused', 'The agent does not have control');
      state.controller = 'none';
      state.paused = true;
      state.waitingForHuman = { reason: (transition.reason ?? 'The agent needs your help in the browser').slice(0, 500), since: transition.now };
      bump();
      return { state, fencesAgent: true, changed: true };
    }
    case 'release-human': {
      if (!current.waitingForHuman)
        return { state, fencesAgent: false, changed: false };
      delete state.waitingForHuman;
      return { state, fencesAgent: false, changed: true };
    }
  }
}

// A person used the browser window itself. Input at the window cannot be refused, so it takes control the way a
// viewer's take does: the agent is fenced and has to wait for an explicit return. A viewer that wants to drive
// takes control from the window with a normal take.
export function windowTakeover(current: ControlState): ControlChange {
  if (current.controller === 'human')
    return { state: current, fencesAgent: false, changed: false };
  const state: ControlState = { ...current };
  state.controller = 'human';
  state.humanSource = 'window';
  delete state.humanViewerId;
  delete state.waitingForHuman;
  state.controllerConnected = true;
  state.paused = false;
  state.private = false;
  state.generation += 1;
  return { state, fencesAgent: current.controller === 'agent', changed: true };
}

// Why an agent command cannot run now, or undefined when it can.
export function agentCommandRefusal(state: ControlState, controlGeneration: number): PlaySpanError | undefined {
  if (state.private)
    return new PlaySpanError('private_mode', 'The person is signing in privately; the browser is not available to the agent');
  if (state.controller === 'human')
    return new PlaySpanError('human_control', 'A person has control of the browser; wait until control is returned');
  if (state.controller === 'none') {
    const reason = state.waitingForHuman ? 'The session waits for the person (requested help)' : 'The person paused the agent';
    return new PlaySpanError('session_paused', reason);
  }
  if (controlGeneration !== state.generation)
    return new PlaySpanError('stale_control', `Control changed since the agent last acted (generation ${state.generation}); observe the page again before acting`);
  return undefined;
}

export function humanInputRefusal(state: ControlState, viewerId: string, generation: number): PlaySpanError | undefined {
  if (state.controller !== 'human' || state.humanViewerId !== viewerId)
    return new PlaySpanError('forbidden', 'Take control before you use the browser');
  if (generation !== state.generation)
    return new PlaySpanError('stale_control', 'Control changed; input from the earlier control period is ignored');
  return undefined;
}
