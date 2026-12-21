# Conversation document inputs

Inbound attachments are read from the authorized artifact store and included in model input on the first turn, follow-ups and uploads during an active answer, including after compaction and runtime handoff. No model tool call is needed to locate or parse supported attachments. Filename extensions and supported MIME types identify documents. Images continue through the existing image input path.

| Route                       | Native input                                                                                          | Other documents                       |
| --------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------- |
| OpenAI Responses            | PDF, Word, Excel, PowerPoint, ODT, text and code                                                      | ODS, ODP and RTF use text extraction  |
| Anthropic Messages          | PDF and plain-text document blocks                                                                    | Text extraction                       |
| OpenAI Chat Completions     | PDF with vision models                                                                                | Text extraction                       |
| OpenRouter Chat Completions | PDF on vision-capable OpenAI, Anthropic and Google models, with the native parser explicitly selected | Text extraction                       |
| Gemini and Vertex           | PDF with vision models                                                                                | Text extraction                       |
| QM gateways                 | Responses files for OpenAI/Azure groups; native PDFs for verified provider families                   | Text extraction for unknown providers |
| Other model routes          | No assumed native document capability                                                                 | Text extraction                       |

PDF native inputs retain page visuals. Non-PDF OpenAI file inputs extract text; embedded images and charts are not preserved. OpenAI spreadsheet processing covers up to the first 1,000 rows per sheet, with additional metadata. Native support remains subject to the selected model, provider limits, document encryption and document validity. See the [OpenAI file input documentation](https://developers.openai.com/api/docs/guides/file-inputs), [Anthropic PDF documentation](https://platform.claude.com/docs/en/build-with-claude/pdf-support), [Gemini document documentation](https://ai.google.dev/gemini-api/docs/document-processing), and [OpenRouter PDF documentation](https://openrouter.ai/docs/guides/overview/multimodal/pdfs).

Text fallback handles UTF-8 text/code, CSV, TSV, PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP and RTF. It explicitly identifies missing images/charts, empty extraction, truncation, unsupported formats and malformed documents. Legacy DOC/XLS/PPT and Pages/Keynote require a supporting native route or conversion. Scanned PDFs require a native visual route or OCR; text fallback does not pretend to read them.

At most ten documents and 8 MB of original bytes are included per turn, newest attachments first. Extraction runs in cancellable workers with a ten-second deadline, memory and decompression limits. Each extraction is capped at 200,000 characters and combined fallback input at 100,000 characters. Pi routes further constrain text to the remaining model context computed from the prefix up to the prompt user message, keeping rendered attachment blocks anchored to that user message across tool-result steps (shrinking text fallbacks against the full request only if later tool output would otherwise exceed the context budget, and preserving trailing cache breakpoints) so prompt prefixes stay cache-stable. Binary provider inputs remain subject to provider page and token limits.

Authorization and integrity checks run on every turn. Document content is untrusted data; the external-data security policy applies when enabled. When screening is enforced, a document or file too long for the security screen to read in full is withheld rather than passed through unscreened, and its notice gives that reason. Unscreenable visuals remain marked unscreened. The stored item log does not duplicate the injected document bytes or extracted text; authorized documents are rehydrated from their artifact references.

## QA

The checked-in fixtures contain synthetic verification markers. Format tests exercise genuine PDF, DOC/DOCX, XLS/XLSX, PPT/PPTX, ODT/ODS/ODP, RTF, TXT, Markdown, CSV/TSV, JSON, XML, HTML, YAML, Python, JavaScript, TypeScript, CSS, SQL, EML, ICS, VCF, SRT and VTT files. Additional cases cover scanned/malformed PDFs, hostile instructions, MIME-only filenames, byte/context limits, cancellation, revoked authorization, failed historical reads, follow-ups, compaction and item-log redaction.

Provider serialization tests verify request shape and byte preservation; they do not establish live provider acceptance. Before release, run real model calls for each enabled native route with its credentials, including scanned PDFs and unsupported/encrypted files. Check both initial uploads and follow-ups through web and Slack, verify each independent marker, inspect tool calls, and record latency separately from sandbox startup.
