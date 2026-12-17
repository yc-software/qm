import Foundation

extension Calendar {
  static var gmt: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .gmt
    return calendar
  }
}

enum CronPreset: Equatable {
  case hourly(minute: Int)
  case daily(hour: Int, minute: Int)
  case weekdays(hour: Int, minute: Int)
  case weekly(day: Int, hour: Int, minute: Int)

  static let weekdayNames = [
    "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
  ]

  init?(expression: String) {
    let fields = expression.split(whereSeparator: \.isWhitespace).map(String.init)
    guard fields.count == 5, let minute = Self.number(fields[0], max: 59), fields[2] == "*",
      fields[3] == "*"
    else { return nil }
    if fields[1] == "*" && fields[4] == "*" {
      self = .hourly(minute: minute)
      return
    }
    guard let hour = Self.number(fields[1], max: 23) else { return nil }
    switch fields[4].uppercased() {
    case "*": self = .daily(hour: hour, minute: minute)
    case "1-5", "MON-FRI": self = .weekdays(hour: hour, minute: minute)
    default:
      guard let day = Self.number(fields[4], max: 7) else { return nil }
      self = .weekly(day: day % 7, hour: hour, minute: minute)
    }
  }

  private static func number(_ field: String, max: Int) -> Int? {
    guard (1...2).contains(field.count), field.allSatisfy({ $0.isASCII && $0.isNumber }),
      let value = Int(field), value <= max
    else { return nil }
    return value
  }

  var expression: String {
    switch self {
    case .hourly(let minute): "\(minute) * * * *"
    case .daily(let hour, let minute): "\(minute) \(hour) * * *"
    case .weekdays(let hour, let minute): "\(minute) \(hour) * * 1-5"
    case .weekly(let day, let hour, let minute): "\(minute) \(hour) * * \(day)"
    }
  }

  var label: String {
    switch self {
    case .hourly(let minute): "Every hour at :\(String(format: "%02d", minute))"
    case .daily(let hour, let minute): "Every day at \(Self.clock(hour, minute))"
    case .weekdays(let hour, let minute): "Weekdays at \(Self.clock(hour, minute))"
    case .weekly(let day, let hour, let minute):
      "Every \(Self.weekdayNames[day]) at \(Self.clock(hour, minute))"
    }
  }

  static func time(hour: Int, minute: Int) -> Date {
    Calendar.gmt.date(
      from: DateComponents(year: 2000, month: 1, day: 1, hour: hour, minute: minute))!
  }

  static func clock(of time: Date) -> (hour: Int, minute: Int) {
    let parts = Calendar.gmt.dateComponents([.hour, .minute], from: time)
    return (parts.hour ?? 0, parts.minute ?? 0)
  }

  private static func clock(_ hour: Int, _ minute: Int) -> String {
    var style = Date.FormatStyle(date: .omitted, time: .shortened)
    style.timeZone = .gmt
    return time(hour: hour, minute: minute).formatted(style)
  }
}

extension NativeCron.Schedule {
  var calendarTimezone: String {
    let configured = timezone?.trimmingCharacters(in: .whitespaces) ?? ""
    return configured.isEmpty ? TimeZone.current.identifier : configured
  }

  var displayTimezone: String? { cron != nil ? calendarTimezone : timezone }

  func label(now: Date = .now) -> String {
    if let cron {
      return CronPreset(expression: cron)?.label
        ?? "Custom: \(cron.split(whereSeparator: \.isWhitespace).joined(separator: " "))"
    }
    if let everyMs { return Self.every(everyMs) }
    guard let firstFireAt else { return "Once" }
    return "Once, \(Self.dateTime(firstFireAt, now: now, timezone: timezone))"
  }

  var timezoneLabel: String {
    let zone = calendarTimezone
    return TimeZone(identifier: zone)?.localizedName(for: .generic, locale: .current) ?? zone
  }

  private static func every(_ ms: Double) -> String {
    let units: [(Double, String)] = [
      (604_800_000, "week"), (86_400_000, "day"), (3_600_000, "hour"), (60_000, "minute"),
    ]
    for (size, unit) in units where ms >= size && ms.truncatingRemainder(dividingBy: size) == 0 {
      return ms == size ? "Every \(unit)" : "Every \(Int(ms / size)) \(unit)s"
    }
    if ms >= 60_000 {
      return "Every \((ms / 60_000).formatted(.number.precision(.fractionLength(0...1))))m"
    }
    return "Every \(Int((ms / 1000).rounded()))s"
  }

  static func dateTime(_ ms: Double, now: Date = .now, timezone: String? = nil) -> String {
    let zone = timezone.flatMap(TimeZone.init(identifier:)) ?? .current
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let date = Date(timeIntervalSince1970: ms / 1000)
    var time = Date.FormatStyle(date: .omitted, time: .shortened)
    time.timeZone = zone
    let clock = date.formatted(time)
    if calendar.isDate(date, inSameDayAs: now) { return clock }
    if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now),
      calendar.isDate(date, inSameDayAs: tomorrow)
    {
      return "tomorrow \(clock)"
    }
    var day = Date.FormatStyle().month(.abbreviated).day()
    if calendar.component(.year, from: date) != calendar.component(.year, from: now) {
      day = day.year()
    }
    day.timeZone = zone
    return "\(date.formatted(day)) \(clock)"
  }
}

extension NativeCron {
  var nextFire: Double? {
    if archived == true || !enabled { return nil }
    if let nextFireAt, nextFireAt.isFinite { return nextFireAt }
    if schedule.cron != nil { return nil }
    guard let lastFiredAt else { return schedule.firstFireAt ?? createdAt }
    return schedule.everyMs.map { lastFiredAt + $0 }
  }

  func runSummary(now: Date = .now) -> String {
    let zone = schedule.displayTimezone
    if let next = nextFire {
      let due = next <= now.timeIntervalSince1970 * 1000
      return "\(due ? "due" : "next") \(Schedule.dateTime(next, now: now, timezone: zone))"
    }
    if let lastFiredAt {
      return
        "last \(Date(timeIntervalSince1970: lastFiredAt / 1000).formatted(.relative(presentation: .named)))"
    }
    if let first = schedule.firstFireAt {
      return "first \(Schedule.dateTime(first, now: now, timezone: zone))"
    }
    return "never fired"
  }
}
