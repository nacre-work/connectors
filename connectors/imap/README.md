# imap

Keeps the messages of a mailbox folder in Nacre layers — any server that
speaks IMAP. A message is a document, identified by its mailbox, folder and
`Message-ID`, a template over its headers picks its layer, an attachment the index reads is
a document of its own, and a message that left the folder is a document that
leaves the index. A message's `UIDVALIDITY:UID` is its version, so a sweep
over a large folder downloads only what arrived.

```bash
docker run -v imap-state:/state \
  -e NACRE_URL=https://nacre.example.com -e NACRE_TOKEN=... \
  -e 'IMAP_URL=imaps://archive%40example.com:...@imap.example.com/Archive' \
  -e IMAP_SINCE=2026-01-01 -e 'IMAP_LAYER=archive' \
  ghcr.io/nacre-work/connectors/imap:0.2.2
```

The shared variables are in the [root README](../../README.md). This connector
also reads:

| variable | meaning | default |
|---|---|---|
| `IMAP_URL` | `imaps://user:password@host[:port]/Folder`. The folder is the path, `INBOX` when there is none; the credential is percent-encoded, so an `@` in the user is `%40`. `imap://` connects in the clear, for a server on a network trusted with the credential — a container beside the stack, never across the internet. The credential is stripped from `/status` and from `metadata.source` | required |
| `IMAP_SINCE` | `YYYY-MM-DD`: only messages the server received on or after it are listed. An older message is not in the listing and is therefore treated as gone, so moving the date forward **removes** what fell behind it and moving it back adds what it reaches | unset |
| `IMAP_LAYER` | A layer, or a template over the message's fields naming one. A message a field it reads is missing from is skipped and counted as `missing_field` | required |
| `IMAP_ALLOWED_LAYERS` | Comma-separated layers `IMAP_LAYER` may name; a message naming another is skipped as `unmapped`. **Required** when the template reads anything but `folder`, `uid` and `uidvalidity`, because every other field is written by whoever sent the message | unset |
| `IMAP_TITLE` | A template for a message's title. An attachment's title is its filename | `${subject\|(no subject)}` |
| `IMAP_METADATA` | `key=template;key=template`, more metadata on every document, over the same fields. A key the connector writes itself is refused | empty |
| `IMAP_ATTACHMENTS` | `false` lists messages only | `true` |
| `IMAP_MAX_BYTES` | Messages above this are skipped as `oversize`, with their attachments, without being downloaded — the listing carries the size | `10485760` |

**A sender writes the headers.** `${to_user}` or `${header_x_layer|inbox}`
lets whoever sends mail to the folder choose among the layers
`IMAP_ALLOWED_LAYERS` names, so name only layers a sender may be allowed to
write into, and give the connector's account `write` on no other.

Templates are literal text with `${field}` and `${field|default}`, nothing
else. The fields a message offers:

| field | meaning |
|---|---|
| `subject` | decoded |
| `from` | the first `From` address |
| `to`, `to_user` | the first `To` address, and its local part — `alice` for `alice@example.com` |
| `date` | the `Date` header, ISO 8601 |
| `message_id` | the `Message-ID` without its angle brackets; absent when the message has none |
| `folder`, `uid` | where it is |
| `header_<name>` | every header, raw and unfolded: lower-case, `-` as `_`, so `X-Layer` is `header_x_layer` and `List-Id` is `header_list_id`. A repeated header keeps its first value |
| `filename`, `ext` | on an attachment only |

**Identity and version are two different things.** A message never changes
in place, but mail clients re-append a corrected copy under the same
`Message-ID` — a draft saved again, a note edited in an app that keeps notes
as mail — and the connector sees that as a change to one document rather than
a removal and an add of two. A folder the server rebuilt (a new
`UIDVALIDITY`) re-versions every message: each is downloaded once more, and
the content hash decides that nothing changed.

**The `external_id`** is `imap:<mailbox>:<folder>:<message-id>`, where
`<mailbox>` is eight hex digits of a SHA-256 of the login and `%`, `/`, `#`
(in the folder, `:` too) are percent-encoded. The prefix is there because the
`Message-ID` is the sender's to choose: without it a crafted message could
name a document somebody else put in the layer and replace it. Where two
messages in the folder claim one `Message-ID`, the lower UID keeps it and the
other is `…:<message-id>#<uidvalidity>:<uid>`, and the log says so; a message
with none is `…:#<uidvalidity>:<uid>`. If the earlier of two such messages
leaves the folder, the other takes the plain name and replaces its document.
An attachment adds `/<filename>`. Changing the login renames every document;
moving the mailbox to another host does not.

**Upgrading from 0.2.2 or earlier.** Keep the state volume. A document the state already
holds keeps the `external_id` it was sent under (the bare `Message-ID`), so
nothing is removed or added twice; messages that arrive afterwards get the
namespaced form. Without the volume every message is sent again under the new
form and the old documents stay in the index until somebody deletes them. Set
`IMAP_ALLOWED_LAYERS` to **every** layer the template currently produces
before starting: the connector refuses to start without it, and a layer left
off the list is removed from the index on the next sweep.

A message the parser refuses — more than a thousand parts, a megabyte of
headers — is skipped as `unreadable`; only the first 64 KiB of a header block
are read into fields.

**Attachments go up as files.** Each message is one document whose content
is its text (the HTML, as text, where there is only HTML). An attachment whose
name's extension or declared type is one the index reads — `pdf`, `docx`,
`pptx`, `xlsx`, `odt`, `odp`, `ods`, `epub`, `rtf` — is a second document,
`<message id>/<filename>`, sent as bytes under that type, in the message's
layer; the index extracts the text. What is attached is read from the
message's structure, so the listing knows every attachment's name and type
without downloading a body, and a message's bytes are downloaded once per
sweep however many attachments it carries. An attachment of any other type —
an image, a signature, a calendar invitation — is skipped as `binary`; two
attachments of one message under one name are one document, the first. A
binary document needs the Nacre deployment to have object storage
(`NACRE_S3_*`), which is the index's rule and not this connector's: without it
every file is refused and counted as `rejected`, with the server's reason in
the log.

Every document carries `metadata.folder`, `metadata.message_id`,
`metadata.from`, `metadata.date` and `metadata.filename` beside the shared
`connector` and `source` — the last is the attachment's name, and empty on a
message, so a search can be narrowed to either kind. The folder is
opened read-only: this connector never marks, moves or deletes a message.
