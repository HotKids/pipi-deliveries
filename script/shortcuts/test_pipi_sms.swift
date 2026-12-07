// Run with the unsigned workflow plist or the Shortcut.wflow from the signed archive.
import Foundation

let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let recipe = try PropertyListSerialization.propertyList(from: data, format: nil) as! [String: Any]
let triggers = recipe["WFWorkflowTriggers"] as! [[String: Any]]
let keywords: [String] = triggers.map { trigger in
    precondition(trigger["WFTriggerIdentifier"] as? String == "WFMessageTrigger")
    let parameters = trigger["WFTriggerSerializedParameters"] as! [String: Any]
    let conditions = parameters["WFMessageConditions"] as! [String: Any]
    let filter = conditions["Value"] as! [String: Any]
    let rules = filter["WFActionParameterFilterTemplates"] as! [[String: Any]]
    precondition(rules.count == 1 && rules[0]["Property"] as? String == "Message" && rules[0]["Operator"] as? Int == 1)
    return (rules[0]["Values"] as! [String: String])["Text"]!
}
let actions = recipe["WFWorkflowActions"] as! [[String: Any]]
let parameters = actions[1]["WFWorkflowActionParameters"] as! [String: Any]
let token = parameters["WFTextActionText"] as! [String: Any]
let value = token["Value"] as! [String: Any]
let attachments = value["attachmentsByRange"] as! [String: [String: Any]]
let bodySource = attachments["{0, 1}"]!
precondition(bodySource["Type"] as? String == "TriggerOutput")
precondition(bodySource["TriggerIdentifier"] as? String == "WFMessageTrigger")
let properties = bodySource["Aggrandizements"] as! [[String: String]]
precondition(properties.map { $0["PropertyName"] } == ["Content"])

let unrelatedMessages = [
    "您的取现申请已受理。",
    "凭028013到样例网点取现，请在有效期内使用。",
    "您的信用卡可用取现额度已更新。",
    "您有一笔 ATM 取款。",
    "点击获取验证码以完成登录。",
    "凭028013到样例门店领取优惠券。",
    "您的快递已发货，物流进度已更新。",
]
for body in unrelatedMessages {
    precondition(!keywords.contains(where: body.contains), "unrelated message matched a native trigger")
}
let patterns = try actions.compactMap { action -> NSRegularExpression? in
    guard action["WFWorkflowActionIdentifier"] as? String == "is.workflow.actions.text.match",
          let params = action["WFWorkflowActionParameters"] as? [String: Any],
          let pattern = params["WFMatchTextPattern"] as? String else { return nil }
    return try NSRegularExpression(pattern: pattern)
}
let cases: [(String, String?, String?, String?)] = [
    ("【欢猫驿站】快递员提醒您，请凭取件码062035到样例收发点3号柜C04智能柜取您的快递", "062035", "样例收发点3号柜C04智能柜", "欢猫驿站"),
    ("【菜鸟驿站】您的包裹已到站，凭4-5-0612到样例乙店取件。", "4-5-0612", "样例乙店", "菜鸟驿站"),
    ("【样例便利】请凭A-007到样例北门服务台取件。", "A-007", "样例北门服务台", "样例便利"),
    ("取件地址：样例北门服务台，取件码：０７－Ａ１２。", "０７－Ａ１２", "样例北门服务台", nil),
    ("[样例柜]您的快件已存入样例花园南门2号柜，开柜码为028013。", "028013", "样例花园南门2号柜", "样例柜"),
    ("取货码 A-012，取货地点：样例东门服务台。", "A-012", "样例东门服务台", nil),
    ("自提码 064012，自提地点：样例社区门卫室。", "064012", "样例社区门卫室", nil),
    ("包裹已送达样例便利店。提货码：A-019。", "A-019", "样例便利店", nil),
    ("您的快递已到样例门卫室，取件码064017。", "064017", "样例门卫室", nil),
    ("取件码028013，请到样例便民服务台取件，感谢使用。", "028013", "样例便民服务台", nil),
    ("您的快件暂存在样例西门寄存柜，暂存码320094。", "320094", "样例西门寄存柜", nil),
    ("您的快递已放在样例北门服务台，快递码2、5、0612，凭码领取。", "2-5-0612", "样例北门服务台", nil),
    ("包裹已到达「样例东门」，凭A8012取件。", "A8012", "样例东门", nil),
    ("您的包裹已由样例西门服务台代签，请用064015取件。", "064015", "样例西门服务台", nil),
    ("包裹已到样例服务台，可凭尾号0436取件。", "0436", "样例服务台", nil),
    ("【样例银行】凭028013到样例网点取现。", nil, nil, nil),
    ("【邮政储蓄银行】您的账户尾号0640已取现。", nil, nil, nil),
    ("您的快递尾号0102已发货，正在前往样例集散中心。", nil, nil, nil),
    ("您的快件尾号0164已到样例门卫室，请及时取件。", nil, nil, nil),
    ("取件码064012，他人签收。", nil, nil, nil),
    ("验证码028013，用于领取优惠券。", nil, nil, nil),
    ("凭028013到样例门店领取优惠券。", nil, nil, nil),
    ("包裹已存入样例北门柜，请及时取件。", nil, nil, nil),
    ("取件码028013，请及时取件。", nil, nil, nil),
    ("取件码028013，取件码028014，请到样例便利店取件。", nil, nil, nil),
    ("取件码028013，开柜码为A-019，取件地点：样例门卫室。", nil, nil, nil),
    ("取件码028013，取件地址：样例甲店，取件地址：样例乙店。", nil, nil, nil),
]
let replacements = try actions.compactMap { action -> (NSRegularExpression, String)? in
    guard action["WFWorkflowActionIdentifier"] as? String == "is.workflow.actions.text.replace",
          let params = action["WFWorkflowActionParameters"] as? [String: Any],
          params["WFReplaceTextRegularExpression"] as? Bool == true,
          let pattern = params["WFReplaceTextFind"] as? String,
          let replacement = params["WFReplaceTextReplace"] as? String else { return nil }
    return (try NSRegularExpression(pattern: pattern), replacement)
}
precondition(patterns.count == 7 && replacements.count == 4)
for (index, item) in cases.enumerated() {
    let (body, code, place, sender) = item
    let text = body as NSString
    let range = NSRange(location: 0, length: text.length)
    func single(_ primary: NSRegularExpression, _ group: Int, fallback: NSRegularExpression? = nil) -> String? {
        var hits = primary.matches(in: body, range: range)
        if hits.isEmpty, let fallback {
            hits = fallback.matches(in: body, range: range)
        }
        return hits.count == 1 ? text.substring(with: hits[0].range(at: group)) : nil
    }
    func cleaned(_ source: String?, using indices: Range<Int>) -> String? {
        guard let source else { return nil }
        return indices.reduce(source) { value, i in
            let (pattern, replacement) = replacements[i]
            return pattern.stringByReplacingMatches(in: value, range: NSRange(value.startIndex..., in: value), withTemplate: replacement)
        }
    }
    let parcel = patterns[0].firstMatch(in: body, range: range) != nil
    let actualCode = cleaned(single(patterns[1], 1, fallback: patterns[2]), using: 0..<2)
    let actualPlace = cleaned(single(patterns[3], 1, fallback: patterns[4]), using: 2..<4)
    if code != nil {
        precondition(keywords.contains(where: body.contains), "no incoming trigger for case \(index)")
        precondition(parcel && actualCode == code && actualPlace == place && single(patterns[5], 0) == sender, "extraction in case \(index)")
    } else {
        precondition(!parcel || actualCode == nil || actualPlace == nil, "unexpected pickup in case \(index)")
    }
}
print("Verified \(cases.count) extraction cases and \(unrelatedMessages.count) messages excluded by the native trigger conditions.")
