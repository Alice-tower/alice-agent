import { base64Size, IMAGE_REQUEST_SIZE_ERROR, MAX_IMAGE_REQUEST_BYTES } from "../api/contracts.ts";
import type { InputPart, ProviderMessage } from "./contracts.ts";
import { ProviderError } from "./errors.ts";

// Bound the image data as it is assembled, then measure the actual UTF-8 JSON
// before recording or sending it. Repeated attachments are serialized separately.
export class ImageRequestSize {
  readonly #providerId: string;
  #encodedBytes = 0;

  constructor(providerId: string, messages: readonly ProviderMessage[]) {
    this.#providerId = providerId;
    for (const message of messages) {
      if ((message.role === "user" || message.role === "tool") && Array.isArray(message.content)) {
        this.addParts(message.content);
      }
    }
  }

  get hasImages() { return this.#encodedBytes > 0; }

  addFile(bytes: number) {
    this.#encodedBytes += base64Size(bytes);
    this.#check(this.#encodedBytes);
  }

  addParts(parts: readonly InputPart[]) {
    for (const part of parts) if (part.type === "image") this.#encodedBytes += part.data.length;
    this.#check(this.#encodedBytes);
  }

  checkBody(body: RequestInit["body"]) {
    if (!this.hasImages) return;
    if (typeof body !== "string") throw new ProviderError("protocol", this.#providerId, "Expected a serialized image request.");
    this.#check(Buffer.byteLength(body));
  }

  #check(bytes: number) {
    if (bytes > MAX_IMAGE_REQUEST_BYTES) {
      throw new ProviderError("image-request-too-large", this.#providerId, IMAGE_REQUEST_SIZE_ERROR);
    }
  }
}
