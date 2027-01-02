import type { RunSource, RunSourceOrigin, RunSourceReason } from '@studio/contracts';
import type { DesignLink } from './links.ts';

/*
 * Interfaces of the sources module (K-441 – K-445): what Jira gives it, and what one reader gives
 * back. Nothing here may put an address, a token or a file's content in an error: an unreadable
 * source carries a reason code only.
 */

/** An attachment of the issue: metadata, never bytes. */
export interface IssueAttachment {
  /** Jira's attachment id (digits). */
  id: string;
  /** The file name as Jira gives it, masked like every Jira text. */
  filename: string;
  /** What Jira says the size is; null when it does not say. */
  sizeBytes: number | null;
}

export interface IssueSourceLink {
  link: DesignLink;
  origin: Exclude<RunSourceOrigin, 'attachment'>;
}

/** Everything of an issue that can become a source. */
export interface IssueSourceMaterial {
  issueKey: string;
  connectionId: string;
  /** The connection's content policy keeps the issue's content from the model: nothing is read. */
  withheld: boolean;
  attachments: IssueAttachment[];
  links: IssueSourceLink[];
  /** Comments, links or attachments were left out (a ceiling, an unreadable part). */
  incomplete: boolean;
  /**
   * The attachment's bytes, GET only, through the connection. Throws `JiraError` or
   * `AttachmentRefused` (`jira/client.ts`).
   */
  download(attachment: IssueAttachment, maxBytes: number, signal: AbortSignal): Promise<Buffer>;
}

export interface IssueSourceOptions {
  /** The conversation whose Jira connection is preferred, as in `JiraService.related`. */
  conversationId?: string | null | undefined;
  connectionId?: string | null | undefined;
  signal?: AbortSignal | undefined;
}

/** What the sources module needs from Jira (`JiraService` implements it). Throws `JiraError`. */
export interface IssueSourcesPort {
  sourceMaterial(issueKey: string, options?: IssueSourceOptions): Promise<IssueSourceMaterial>;
}

/** A source that could not be read. Its message is the reason code, nothing else. */
export class SourceError extends Error {
  readonly reason: RunSourceReason;
  /** The format that was recognised (`xls`, `mp4`), when that is the reason. */
  readonly format: string | undefined;

  constructor(reason: RunSourceReason, format?: string) {
    super(reason);
    this.name = 'SourceError';
    this.reason = reason;
    this.format = format;
  }
}

/** A file written for the agent, relative to the issue's source directory. */
export interface WrittenFile {
  name: string;
  data: Buffer | string;
}

/** What reading one source produced. */
export interface ReadOutcome {
  kind: RunSource['kind'];
  format?: string | undefined;
  /** A better name than the link gave (the design's title). */
  name?: string | undefined;
  files: WrittenFile[];
  sizeBytes: number | null;
  truncated: boolean;
  /** Read, but a part of it could not be had (a design's picture): why. Goes with `truncated`. */
  truncatedReason?: RunSourceReason | undefined;
}
