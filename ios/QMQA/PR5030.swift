import XCTest

final class PR5030: QACase {
  func shootUpward(_ name: String, screens: Int = 3) {
    shot("\(name)-bottom")
    for index in 1...screens {
      scrollUp()
      shot("\(name)-up-\(index)")
    }
  }

  func test01CodeMathDraft() {
    start()
    newChat()
    send(
      "QA parity: do not use tools. Reply with: a 6-line ```python snippet; a 12-line ```text block of plain lines; a ```draft block holding a two-line note to myself; the quadratic formula in display math using $$...$$; inline math \\(e^{i\\pi}+1=0\\); \\[a^2+b^2=c^2\\]; and this markdown image: ![PNG demo](https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png)"
    )
    pause(6)
    shot("streaming")
    waitIdle(200)
    shootUpward("rendered", screens: 4)
    if tap("Show more", timeout: 2) { shot("text-block-expanded") }
    if tap("Copy draft", timeout: 2) { shot("copied-draft") }
    tagCurrentChat("QA parity rendering")
    archiveQAChats()
  }

  func test02Attachments() {
    start()
    newChat()
    send(
      "QA parity: in your sandbox make a small PNG bar chart, a 1-second 440 Hz mp3 tone, a 1-second mp4 clip, a tiny HTML page, and a one-page PDF, then attach all five files to your reply. Keep the reply short."
    )
    waitIdle(420)
    shootUpward("attachments", screens: 3)
    if let image = find(prefix: "Open", timeout: 2) {
      press(image)
      pause(2)
      shot("attachment-preview")
      dismissSheet()
    }
    if tap("Expand", timeout: 2) {
      pause(2)
      shot("html-expanded")
      dismissSheet()
    }
    tagCurrentChat("QA parity attachments")
    archiveQAChats()
  }

  func test03PlaygroundAndSandboxLink() {
    start()
    newChat()
    send(
      "QA parity: build a tiny inline interactive playground (a button that counts clicks). Also write qa-parity.txt containing 'hello' in your workspace and link it in your reply exactly as [qa-parity.txt](sandbox:/home/sprite/workspace/qa-parity.txt). Do not publish an app."
    )
    waitIdle(300)
    shootUpward("playground", screens: 2)
    scrollDown(4)
    if let link = find(containing: "qa-parity.txt", timeout: 3) {
      press(link)
      pause(3)
      shot("sandbox-link-opened")
      dismissSheet()
    }
    if tap("Expand", timeout: 2) {
      pause(2)
      shot("playground-expanded")
      dismissSheet()
    }
    tagCurrentChat("QA parity playground")
    archiveQAChats()
  }

  func test04StreamingScrollAndHeader() {
    start()
    newChat()
    send(
      "QA parity: do not use tools. Write a 70-line python script with comments in one code block, then one sentence about it with a [link](https://example.com)."
    )
    pause(8)
    shot("streaming-code")
    scrollUp(2)
    pause(1)
    shot("scrolled-up-while-streaming")
    waitIdle(200)
    shot("finished-scrolled-up")
    if tap("Jump to latest message", timeout: 2) { shot("jumped-to-latest") }
    let reply = any.matching(pred("identifier BEGINSWITH %@", "message-")).allElementsBoundByIndex
      .last
    if let reply, reply.exists {
      reveal(reply)
      reply.press(forDuration: 1.3)
      pause(1.2)
      shot("reply-menu")
      dismissMenu()
    }
    let mine = any.matching(pred("identifier BEGINSWITH %@", "message-")).allElementsBoundByIndex
      .first
    if let mine, mine.exists {
      scrollUp(6)
      if mine.isHittable {
        mine.press(forDuration: 1.3)
        pause(1.2)
        shot("own-message-menu")
        dismissMenu()
      }
    }
    tagCurrentChat("QA parity streaming")
    archiveQAChats()
  }
}
