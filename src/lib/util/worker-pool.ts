// Worker pool for managing parallel downloads and decompression

import { sharedMemoryManager } from './shared-memory-manager';
import { answerAuthRefresh, isAuthRefreshRequest } from './worker-auth-refresh';

export interface VolumeMetadata {
  volumeUuid: string;
  driveFileId: string;
  seriesTitle: string;
  volumeTitle: string;
  driveModifiedTime?: string;
  driveSize?: number;
}

export interface WorkerTask {
  id: string;
  data?: any; // Direct data to send to worker (if prepareData is not used)
  prepareData?: () => Promise<any>; // Lazy data preparation function (called just before worker starts)
  memoryRequirement?: number; // Memory requirement in bytes
  provider?: string; // Provider identifier for concurrency tracking (e.g., 'google-drive:upload', 'mega:download', 'export-for-download')
  providerConcurrencyLimit?: number; // Max concurrent operations for this provider:operation
  metadata?: VolumeMetadata; // Optional metadata for volume downloads
  onProgress?: (progress: any) => void;
  onComplete?: (result: any, completeTask: () => void) => void;
  onError?: (error: any) => void;
}

// Type for worker constructor
type WorkerConstructor = new () => Worker;

export class WorkerPool {
  private workers: Worker[] = [];
  private taskQueue: WorkerTask[] = [];
  private activeTasks: Map<string, WorkerTask> = new Map();
  private workerTaskMap: Map<Worker, string | null> = new Map();
  private maxConcurrent: number;
  private providerOperationCounts: Map<string, number> = new Map(); // Track concurrent operations per provider
  private workerConstructor: WorkerConstructor;
  private poolId: string; // Unique identifier for this pool
  /**
   * Tasks whose `onComplete` or `onError` has been called: each settles
   * EXACTLY ONCE. A handler can terminate the pool re-entrantly (the last
   * pool user's error handler counts it down to zero), and `terminate()` must
   * not reject a task that is already settled — nor reject it a second time.
   */
  private settledTasks = new WeakSet<WorkerTask>();

  constructor(
    poolId: string,
    workerConstructor: WorkerConstructor,
    maxConcurrent = 4,
    maxMemoryMB = 500
  ) {
    this.poolId = poolId;
    this.workerConstructor = workerConstructor;
    this.maxConcurrent = Math.max(1, Math.min(maxConcurrent, navigator.hardwareConcurrency || 4));

    // Initialize shared memory manager limit (only needs to be set once, but multiple calls are safe)
    sharedMemoryManager.setMemoryLimit(maxMemoryMB);

    console.log(
      `Worker pool [${poolId}]: ${this.maxConcurrent} workers, ${maxMemoryMB}MB shared limit`
    );

    // Initialize workers
    for (let i = 0; i < this.maxConcurrent; i++) {
      this.addWorker();
    }
  }

  private addWorker(): Worker {
    // Create a new worker using the provided constructor
    const worker = new this.workerConstructor();

    worker.onmessage = (event) => {
      // A worker's request was refused (401) under a bearer token: the main
      // thread replaces it once for everyone and answers this worker.
      // Handled before any logging below — the message carries the token.
      if (isAuthRefreshRequest(event.data)) {
        void answerAuthRefresh(event.data).then((result) => worker.postMessage(result));
        return;
      }

      const taskId = this.workerTaskMap.get(worker);
      if (!taskId) {
        console.warn('Worker pool: Received message but no taskId found', event.data);
        return;
      }

      const task = this.activeTasks.get(taskId);
      if (!task) {
        console.warn(
          'Worker pool: Received message but no task found for taskId',
          taskId,
          event.data
        );
        return;
      }

      const data = event.data;

      if (data.type === 'progress' && task.onProgress) {
        task.onProgress(data);
      } else if (data.type === 'complete' && task.onComplete) {
        console.log(`Worker pool: Calling onComplete for task ${taskId}`, {
          hasData: !!data.data,
          dataType: typeof data.data,
          dataSize: data.data?.byteLength
        });

        const onComplete = task.onComplete;
        this.settle(task, () =>
          onComplete(data, () => {
            this.completeTask(worker);
          })
        );
      } else if (data.type === 'error' && task.onError) {
        console.error(`Worker pool: Error for task ${taskId}:`, data.error);
        const onError = task.onError;
        this.settle(task, () => onError(data));
        this.completeTask(worker);
      }
    };

    worker.onerror = (error) => {
      console.error('Worker pool: Worker error event:', error);

      // A worker that failed is never used again: one whose script did not load
      // answers nothing, so a task given to it would wait for ever and hold up
      // the queue. `processQueue` starts a new worker when a task needs one.
      worker.terminate();
      this.workers = this.workers.filter((w) => w !== worker);

      const taskId = this.workerTaskMap.get(worker);
      if (!taskId) {
        this.workerTaskMap.delete(worker);
        return;
      }

      const task = this.activeTasks.get(taskId);
      if (task && task.onError) {
        console.error(`Worker pool: Calling onError for task ${taskId}`, error.message);
        const onError = task.onError;
        // No message: the worker's script did not load, as in a page still open from before an update.
        const reason = error.message || 'Reload the page and try again.';
        this.settle(task, () => onError({ type: 'error', fileId: taskId, error: reason }));
      } else {
        console.warn(`Worker pool: No onError handler for task ${taskId}`);
      }

      this.completeTask(worker);
      this.workerTaskMap.delete(worker);
    };

    this.workers.push(worker);
    this.workerTaskMap.set(worker, null);
    return worker;
  }

  private completeTask(worker: Worker) {
    const taskId = this.workerTaskMap.get(worker);
    if (taskId) {
      const task = this.activeTasks.get(taskId);
      if (task) {
        // Release memory via shared memory manager
        if (task.memoryRequirement) {
          sharedMemoryManager.release(this.poolId, taskId);
        }

        // Decrement provider operation count
        if (task.provider) {
          const currentCount = this.providerOperationCounts.get(task.provider) || 0;
          const newCount = Math.max(0, currentCount - 1);
          this.providerOperationCounts.set(task.provider, newCount);
          console.log(
            `[${this.poolId}] Task ${taskId} completed. Provider ${task.provider} operations: ${newCount}/${task.providerConcurrencyLimit || 'unlimited'}`
          );
        }
      }
      this.activeTasks.delete(taskId);
      this.workerTaskMap.set(worker, null);
    }

    // Process the queue to assign next tasks
    this.processQueue();
  }

  private processQueue() {
    // Process as many tasks from the queue as possible based on memory and provider constraints
    // Multiple providers can run concurrently up to their individual limits

    while (this.taskQueue.length > 0) {
      // Find an available worker first
      const availableWorker = this.workers.find(
        (worker) => this.workerTaskMap.get(worker) === null
      );
      if (!availableWorker && this.workers.length >= this.maxConcurrent) {
        // No available workers, can't process more tasks right now
        break;
      }

      // Check memory constraint via shared memory manager
      // Only block if we're currently OVER the limit (not if adding would exceed)
      // This allows large single tasks to run even if they exceed the conservative limit
      if (!sharedMemoryManager.canStartNewTask(this.activeTasks.size > 0)) {
        const memoryStats = sharedMemoryManager.getStats();
        console.log(
          `[${this.poolId}] Currently over memory limit. Waiting for tasks to complete. Total: ${(memoryStats.current / (1024 * 1024)).toFixed(1)}MB / ${(memoryStats.max / (1024 * 1024)).toFixed(1)}MB (${memoryStats.percentUsed.toFixed(1)}%)`
        );
        break;
      }

      // Find the first task in queue whose provider is not at its limit
      let taskIndex = -1;
      let eligibleTask: WorkerTask | null = null;

      for (let i = 0; i < this.taskQueue.length; i++) {
        const task = this.taskQueue[i];

        // Check provider concurrency constraint
        if (task.provider && task.providerConcurrencyLimit !== undefined) {
          const currentProviderCount = this.providerOperationCounts.get(task.provider) || 0;
          if (currentProviderCount >= task.providerConcurrencyLimit) {
            // This provider is at limit, skip this task
            continue;
          }
        }

        // Found an eligible task!
        taskIndex = i;
        eligibleTask = task;
        break;
      }

      // No eligible tasks found (all providers at their limits)
      if (!eligibleTask || taskIndex === -1) {
        console.log('All providers at concurrency limits. Waiting for tasks to complete.');
        break;
      }

      // Remove the eligible task from queue
      this.taskQueue.splice(taskIndex, 1);

      const memoryRequired = eligibleTask.memoryRequirement || 0;

      // Reserve memory via shared memory manager (always succeeds - blocking is done earlier via canStartNewTask)
      sharedMemoryManager.reserve(this.poolId, eligibleTask.id, memoryRequired);

      // Update provider operation count
      if (eligibleTask.provider) {
        const currentCount = this.providerOperationCounts.get(eligibleTask.provider) || 0;
        this.providerOperationCounts.set(eligibleTask.provider, currentCount + 1);
        console.log(
          `[${this.poolId}] Starting task ${eligibleTask.id}. Provider: ${eligibleTask.provider} (${currentCount + 1}/${eligibleTask.providerConcurrencyLimit || 'unlimited'})`
        );
      } else {
        console.log(`[${this.poolId}] Starting task ${eligibleTask.id}`);
      }

      // Assign task to worker
      this.assignTaskToWorker(availableWorker ?? this.addWorker(), eligibleTask);
    }
  }

  private async assignTaskToWorker(worker: Worker, task: WorkerTask) {
    this.activeTasks.set(task.id, task);
    this.workerTaskMap.set(worker, task.id);

    try {
      // If task has prepareData function, call it to get the data just-in-time
      let data = task.data;
      if (task.prepareData) {
        console.log(`Worker pool: Preparing data for task ${task.id}...`);
        data = await task.prepareData();
      }

      if (!data) {
        throw new Error('No data provided for worker task');
      }

      worker.postMessage(data);
    } catch (error) {
      console.error(`Worker pool: Error preparing data for task ${task.id}:`, error);

      // Call onError if available
      const onError = task.onError;
      if (onError) {
        this.settle(task, () =>
          onError({
            type: 'error',
            fileId: task.id,
            error: error instanceof Error ? error.message : 'Failed to prepare task data'
          })
        );
      }

      // Clean up the failed task
      this.completeTask(worker);
    }
  }

  public addTask(task: WorkerTask) {
    // Add memory requirement if not specified
    if (task.memoryRequirement === undefined) {
      // Default to a conservative estimate if not provided
      task.memoryRequirement = 50 * 1024 * 1024; // 50 MB default
    }

    // A task object handed over again (a retry) settles again.
    this.settledTasks.delete(task);

    // Add task to queue
    this.taskQueue.push(task);

    // Try to process the queue immediately
    this.processQueue();
  }

  /**
   * Stop every worker. Tasks still in flight or queued are REJECTED through
   * their `onError` — their callers await them, and a task dropped silently
   * would leave its caller waiting forever.
   */
  public terminate() {
    const unsettled = [...this.activeTasks.values(), ...this.taskQueue];

    // Terminate all workers
    for (const worker of this.workers) {
      worker.terminate();
    }

    // Release all memory reservations for this pool
    for (const taskId of this.activeTasks.keys()) {
      sharedMemoryManager.release(this.poolId, taskId);
    }

    this.workers = [];
    this.taskQueue = [];
    this.activeTasks.clear();
    this.workerTaskMap.clear();
    this.providerOperationCounts.clear();

    for (const task of unsettled) {
      const onError = task.onError;
      if (!onError) continue;
      try {
        this.settle(task, () =>
          onError({ type: 'error', fileId: task.id, error: 'Worker pool terminated' })
        );
      } catch (error) {
        console.error(`Worker pool: error handler of task ${task.id} threw`, error);
      }
    }
  }

  /**
   * Cancel every unsettled task `matches` picks, and keep the rest of the pool
   * running. A queued task just leaves the queue. A task in flight loses its
   * worker, which is terminated (any request it had open goes with it), and a
   * fresh worker takes its place. Each task is rejected through its `onError`
   * with `kind: 'cancelled'`, so a caller awaiting it is released and can tell
   * a cancellation from a failure.
   *
   * A task that has already settled is left alone: its `onComplete` is the main
   * thread finishing work the worker already did.
   *
   * Returns how many tasks were cancelled.
   */
  public cancelTasks(matches: (task: WorkerTask) => boolean, reason = 'Cancelled'): number {
    const cancelled: WorkerTask[] = [];

    this.taskQueue = this.taskQueue.filter((task) => {
      if (this.settledTasks.has(task) || !matches(task)) return true;
      cancelled.push(task);
      return false;
    });

    for (const [worker, taskId] of [...this.workerTaskMap]) {
      if (!taskId) continue;
      const task = this.activeTasks.get(taskId);
      if (!task || this.settledTasks.has(task) || !matches(task)) continue;
      cancelled.push(task);

      worker.terminate();
      this.workerTaskMap.delete(worker);
      this.workers = this.workers.filter((w) => w !== worker);
      if (task.memoryRequirement) sharedMemoryManager.release(this.poolId, taskId);
      if (task.provider) {
        const count = this.providerOperationCounts.get(task.provider) || 0;
        this.providerOperationCounts.set(task.provider, Math.max(0, count - 1));
      }
      this.activeTasks.delete(taskId);
      this.addWorker();
    }

    for (const task of cancelled) {
      const onError = task.onError;
      if (!onError) {
        this.settledTasks.add(task);
        continue;
      }
      try {
        this.settle(task, () =>
          onError({ type: 'error', fileId: task.id, error: reason, kind: 'cancelled' })
        );
      } catch (error) {
        console.error(`Worker pool: error handler of task ${task.id} threw`, error);
      }
    }

    if (cancelled.length > 0) this.processQueue();
    return cancelled.length;
  }

  /**
   * Run `handler` (the task's `onComplete` or `onError`) unless the task has
   * already settled. Marked BEFORE the call, so a handler that terminates the
   * pool re-entrantly is not followed by a second, "terminated" rejection.
   */
  private settle(task: WorkerTask, handler: () => void): void {
    if (this.settledTasks.has(task)) return;
    this.settledTasks.add(task);
    handler();
  }

  public get activeTaskCount() {
    return this.activeTasks.size;
  }

  public get queuedTaskCount() {
    return this.taskQueue.length;
  }

  public get totalPendingTasks() {
    return this.activeTaskCount + this.queuedTaskCount;
  }

  public get memoryUsage() {
    // Return shared memory stats (all pools combined)
    return sharedMemoryManager.getStats();
  }

  public get maxConcurrentWorkers() {
    return this.maxConcurrent;
  }
}
