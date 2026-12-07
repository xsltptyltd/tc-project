import type { DeviceId, Envelope } from 'tc-protocol';
import type { Connection, ContactStore, FileGrant, FileRecord, InvitationRecord, Store } from '../core/ports';

/**
 * In-memory Store — and ContactStore — for tests and the local server. Nothing survives
 * a restart.
 */
export class MemoryStore implements Store, ContactStore {
  readonly connections = new Map<string, Connection>();
  readonly messages = new Map<string, Envelope>();
  /** Ids of stored messages that have been handed to their receiver at least once. */
  readonly delivered = new Set<string>();
  /** By token id. */
  readonly invitations = new Map<string, InvitationRecord>();
  /** Each device's contacts. A contact is always recorded on both sides. */
  readonly contacts = new Map<DeviceId, Set<DeviceId>>();
  /** Files being sent, by file id (D22). */
  readonly files = new Map<string, FileRecord>();
  /** By file id: the receivers that still have a grant — who have not said they have it (D24). */
  readonly waiting = new Map<string, Set<DeviceId>>();
  /** By file id: how many download links each receiver was given (D27). */
  readonly linksGiven = new Map<string, Map<DeviceId, number>>();

  /** @param now epoch seconds; what the sweeper compares `expiresAt` with */
  constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  /**
   * Deletes every expired message, whoever it is for, every expired invitation and file.
   * A lasting message (D26) never expires: it goes when acknowledged, or with its contact.
   */
  sweep(now = this.now()): void {
    for (const message of this.messages.values()) {
      if (message.expiresAt !== undefined && message.expiresAt <= now) this.remove(message.id);
    }
    for (const invitation of this.invitations.values()) {
      if (invitation.expiresAt <= now) this.invitations.delete(invitation.tokenId);
    }
    for (const file of this.files.values()) {
      if (file.expiresAt <= now) this.forgetFile(file.fileId);
    }
  }

  /**
   * Sweeps every `intervalMs` until the returned function is called — what DynamoDB's
   * TTL does for the real table, so an expired message is deleted even if nobody ever
   * asks for it. It does not keep the process alive.
   */
  startSweeping(intervalMs: number): () => void {
    const timer = setInterval(() => this.sweep(), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  async putConnection(connection: Connection): Promise<void> {
    this.connections.set(connection.connectionId, connection);
  }
  async deleteConnection(connectionId: string): Promise<void> {
    this.connections.delete(connectionId);
  }
  async getConnection(connectionId: string): Promise<Connection | undefined> {
    return this.connections.get(connectionId);
  }
  async listConnections(deviceId: DeviceId): Promise<Connection[]> {
    return [...this.connections.values()].filter((c) => c.deviceId === deviceId);
  }
  async putMessage(envelope: Envelope): Promise<void> {
    this.messages.set(envelope.id, envelope);
  }
  async listMessages(deviceId: DeviceId, now: number): Promise<Envelope[]> {
    // Sweeping first means nothing expired is returned, even between two timed sweeps.
    this.sweep(now);
    // A Map iterates in insertion order, which is the order they were sent.
    return [...this.messages.values()].filter((message) => message.to === deviceId);
  }
  async deleteMessage(deviceId: DeviceId, messageId: string): Promise<void> {
    if (this.messages.get(messageId)?.to === deviceId) this.remove(messageId);
  }
  async markDelivered(to: DeviceId, messageId: string): Promise<boolean> {
    if (this.messages.get(messageId)?.to !== to) return false;
    this.delivered.add(messageId);
    return true;
  }
  async unsendMessages(from: DeviceId, to: DeviceId, messageId?: string): Promise<void> {
    for (const message of this.messages.values()) {
      if (messageId !== undefined && message.id !== messageId) continue;
      // A lasting message — a read receipt — is never taken back (D26).
      if (message.expiresAt === undefined) continue;
      if (message.from === from && message.to === to && !this.delivered.has(message.id)) {
        this.remove(message.id);
      }
    }
  }

  async putInvitation(invitation: InvitationRecord): Promise<boolean> {
    if (this.invitations.has(invitation.tokenId)) return false;
    this.invitations.set(invitation.tokenId, { ...invitation });
    return true;
  }
  async acceptInvitation(
    tokenId: string,
    { inviter, invitee }: { inviter: DeviceId; invitee: DeviceId },
    now: number,
  ): Promise<InvitationRecord | undefined> {
    // No await between the check and the write: nothing can come in between.
    const invitation = this.invitations.get(tokenId);
    if (!invitation || invitation.inviter !== inviter) return undefined;
    if (invitation.expiresAt <= now || invitation.acceptedBy !== undefined) return undefined;
    invitation.acceptedBy = invitee;
    this.addContact(inviter, invitee);
    return { ...invitation };
  }
  async isContact(owner: DeviceId, other: DeviceId): Promise<boolean> {
    return this.contacts.get(owner)?.has(other) ?? false;
  }
  async listContacts(owner: DeviceId): Promise<DeviceId[]> {
    return [...(this.contacts.get(owner) ?? [])];
  }
  async removeContact(a: DeviceId, b: DeviceId): Promise<void> {
    for (const [owner, other] of [[a, b], [b, a]] as const) {
      const mine = this.contacts.get(owner);
      mine?.delete(other);
      // An empty set says nothing, but nothing is kept.
      if (mine?.size === 0) this.contacts.delete(owner);
    }
  }

  /**
   * Makes two devices contacts of each other, both sides at once. Accepting an invitation
   * is the only way the backend does this; tests call it directly to start from contacts.
   */
  addContact(a: DeviceId, b: DeviceId): void {
    for (const [owner, other] of [[a, b], [b, a]] as const) {
      const mine = this.contacts.get(owner) ?? new Set<DeviceId>();
      mine.add(other);
      this.contacts.set(owner, mine);
    }
  }

  async deleteMessagesBetween(a: DeviceId, b: DeviceId): Promise<void> {
    for (const message of this.messages.values()) {
      const between = (message.from === a && message.to === b) || (message.from === b && message.to === a);
      if (between) this.remove(message.id);
    }
  }

  async putFile(file: FileRecord): Promise<void> {
    this.files.set(file.fileId, { ...file, to: [...file.to] });
    this.waiting.set(file.fileId, new Set(file.to));
  }
  async getFile(to: DeviceId, fileId: string, now: number): Promise<FileGrant | undefined> {
    const file = this.files.get(fileId);
    if (!file || !this.waiting.get(fileId)?.has(to) || file.expiresAt <= now) return undefined;
    return { fileId, from: file.from, to, size: file.size, expiresAt: file.expiresAt };
  }
  async countDownloadLink(to: DeviceId, fileId: string, max: number): Promise<boolean> {
    if (!this.waiting.get(fileId)?.has(to)) return false;
    const given = this.linksGiven.get(fileId) ?? new Map<DeviceId, number>();
    const count = given.get(to) ?? 0;
    if (count >= max) return false;
    given.set(to, count + 1);
    this.linksGiven.set(fileId, given);
    return true;
  }
  async releaseFile(to: DeviceId, fileId: string): Promise<boolean> {
    const waiting = this.waiting.get(fileId);
    if (!waiting?.delete(to)) return false;
    if (waiting.size > 0) return false;
    this.forgetFile(fileId);
    return true;
  }
  async releaseFilesBetween(a: DeviceId, b: DeviceId): Promise<string[]> {
    const gone: string[] = [];
    for (const file of [...this.files.values()]) {
      const receiver = file.from === a ? b : file.from === b ? a : undefined;
      if (receiver !== undefined && (await this.releaseFile(receiver, file.fileId))) gone.push(file.fileId);
    }
    return gone;
  }

  private forgetFile(fileId: string): void {
    this.files.delete(fileId);
    this.waiting.delete(fileId);
    this.linksGiven.delete(fileId);
  }

  /** Nothing about a deleted message is kept, not even that it was delivered. */
  private remove(messageId: string): void {
    this.messages.delete(messageId);
    this.delivered.delete(messageId);
  }
}
