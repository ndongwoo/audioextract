/** Message protocol between main UI thread and the offline extraction Web Worker. */

import type { AudiogramResult, FormType } from '../engine/models.ts';
import type { ProgressStage } from '../engine/pipeline.ts';

export type ToWorker = {
  type: 'extract';
  jobId: number;
  fileName: string;
  width: number;
  height: number;
  rgbaBuffer: ArrayBuffer;
  baseUrl: string;
  /** Form chosen by the user; omitted for automatic detection. */
  forcedForm?: FormType;
};

export type FromWorker =
  | { type: 'progress'; jobId: number; stage: ProgressStage }
  | { type: 'result'; jobId: number; result: AudiogramResult }
  | { type: 'error'; jobId: number; message: string };
