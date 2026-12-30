/** Message protocol between main UI thread and the offline extraction Web Worker. */

import type { AudiogramResult } from '../engine/models.ts';
import type { ProgressStage } from '../engine/pipeline.ts';

export type ToWorker = {
  type: 'extract';
  jobId: number;
  fileName: string;
  width: number;
  height: number;
  rgbaBuffer: ArrayBuffer;
  baseUrl: string;
};

export type FromWorker =
  | { type: 'progress'; jobId: number; stage: ProgressStage }
  | { type: 'result'; jobId: number; result: AudiogramResult }
  | { type: 'error'; jobId: number; message: string };
