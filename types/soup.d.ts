declare module "gi://Soup?version=3.0" {
  import GLib from "gi://GLib";

  export class Session {
    timeout: number;
    constructor();
    send_and_read(msg: Message, cancellable: null): GLib.Bytes | null;
  }

  export class Message {
    status_code: number;
    request_headers: {
      append(name: string, value: string): void;
    };
    static new(method: string, uri: string): Message;
    set_request_body_from_bytes(contentType: string, bytes: GLib.Bytes): void;
  }

  export default { Session, Message };
}
