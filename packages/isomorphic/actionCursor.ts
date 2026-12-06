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

// The action overlay shows an action for some time before the action starts.
// The cursor of the overlay moves to the action point during the first part of that time.
export const actionCursorMoveRatio = 0.6;
export const actionCursorMinMoveDuration = 80;
export const actionCursorMaxMoveDuration = 400;

// The time in milliseconds that the cursor moves, for an action that the overlay shows for `actionDuration` milliseconds.
export function actionCursorMoveDuration(actionDuration: number): number {
  return Math.max(actionCursorMinMoveDuration, Math.min(actionDuration * actionCursorMoveRatio, actionCursorMaxMoveDuration));
}
