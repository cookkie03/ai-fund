/** Runs async sections one at a time, in arrival order. It is not re-entrant: a section must not enter it again. */
export class Mutex {
  #last: Promise<unknown> = Promise.resolve();

  /** Waits for the sections before this one, runs `section` and returns its result. */
  run<T>(section: () => Promise<T> | T): Promise<T> {
    const result = this.#last.then(section);
    this.#last = result.catch(() => undefined); // the caller gets the error; the next section still runs
    return result;
  }
}
