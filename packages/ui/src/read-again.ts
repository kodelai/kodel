/**
 * One thing read again when asked, never two reads at once: an ask while a read runs makes one more after it, and every
 * answer is kept. A screen that read anew on every event of a busy stream, dropping the read before it, never showed a
 * slow answer (F23: a task's panel kept the task it showed before). No preact here: it is tested apart from the screen.
 */
export class ReadAgain<T> {
  private reading = false;
  private again = false;
  private gone = false;

  /** `read` never rejects: a failure is an answer of its own. */
  constructor(
    private readonly read: () => Promise<T>,
    private readonly answer: (value: T) => void,
  ) {}

  ask(): void {
    if (this.gone) return;
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    void this.read().then((value) => {
      this.reading = false;
      if (this.gone) return;
      this.answer(value);
      if (this.again) {
        this.again = false;
        this.ask();
      }
    });
  }

  /** The screen went: no answer is given to it any more. */
  stop(): void {
    this.gone = true;
  }
}
