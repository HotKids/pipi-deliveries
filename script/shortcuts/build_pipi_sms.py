"""Build the signed native Pipi SMS shortcut on macOS with python3 build_pipi_sms.py."""

import json
import plistlib
import subprocess
import tempfile
import uuid
from pathlib import Path


V8_RULES = json.loads(Path(__file__).with_name("pickup_sms_v8.json").read_text())
CODE_ATOM = r"[A-Za-z0-9Ａ-Ｚａ-ｚ０-９]"
CODE = rf"{CODE_ATOM}+(?:(?:[-－—_]|(?<=\d)[,、](?=\d)){CODE_ATOM}+)*"
CODE_LABEL = r"(?:取件码|取货码|自提码|提货码|开柜码|快递码|暂存码)"
PARCEL_CONTEXT = rf"(?:{V8_RULES['parcelContext']}|{CODE_LABEL})"
PLACE_CHAR = r"[^，。；！？,;!?\r\n【】]"
COLLECT = r"(?:(?:领取|拿取|提取|取走|取)(?:您的?|你的?)?(?:快递|快件|包裹)|取件|取货|领取|自提)"
PARCEL_COLLECT = r"(?:(?:领取|提取|取)(?:您的?|你的?)?(?:快递|快件|包裹)|取件|取货)"
DESTINATION = r"(?:前往|到|至|在)"
PICKUP_CODE = (
    rf"(?:{CODE_LABEL}\h*(?:为|是)?\h*[:：]?\h*[「“\"]?|"
    rf"凭\h*(?={CODE}\h*{DESTINATION}{PLACE_CHAR}+?{PARCEL_COLLECT})|"
    rf"凭(?:运单|快递|快件)?尾号\h*(?={CODE}\h*{PARCEL_COLLECT}))({CODE})"
)
LOCATION_LABEL = r"(?:取件|取货|自提|提货|领取|存放)(?:地址|地点|位置)\h*[:：]?\h*"
STORED = r"(?:已(?:经)?(?:存放[于在到至]|存[于入在至]|放[在至入到]|投递[至到]|投放[至到]|送[达至到])|存放[于在])"
ARRIVED = r"(?:包裹|快递|快件)已(?:经)?(?:到达|抵达|到)(?!站\h*(?:[，。；,;！!？?\r\n]|\z))"
PICKUP_LOCATION = (
    rf"(?:{LOCATION_LABEL}|{STORED}|{ARRIVED}|请(?:前往|到|至)|"
    rf"{DESTINATION}(?={PLACE_CHAR}+?(?:{COLLECT}|(?:请)?凭)))\h*"
    rf"({PLACE_CHAR}+?)(?=\h*(?:(?:请)?(?:及时|尽快)?{COLLECT}|(?:请)?凭|{CODE_LABEL}|[，。；！？,;!?\r\n【】]|\z))"
)
SENDER = r"(?<=\A【)[^【】\r\n]+(?=】)|(?<=\A\[)[^\[\]\r\n]+(?=\])"
REFERENCE_CODE = rf"({V8_RULES['pickupCode']})(?!{CODE_ATOM}|[-－—_]{CODE_ATOM})"
REFERENCE_LOCATION = r"((?!他人签收)(?=[^\s，,。；;！!？?]{2})(?:" + V8_RULES["pickupLocation"] + "))"
MESSAGE_KEYWORDS = ("取件", "取货", "提货", "自提码", "开柜码", "暂存码", "快递码",
                    "取快递", "取包裹", "包裹已到", "快递已到", "快件已到")
UPDATE_LINK = r"\Ahttps://www\.icloud\.com/shortcuts/[0-9a-fA-F]{32}\z"


def identifier(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "me.pipi.deliveries/pipi-sms/" + name)).upper()


def action(name, **parameters):
    return {"WFWorkflowActionIdentifier": "is.workflow.actions." + name,
            "WFWorkflowActionParameters": parameters}


def output(name):
    return {"Type": "ActionOutput", "OutputUUID": identifier(name), "OutputName": name}


def variable(value):
    return {"WFSerializationType": "WFTextTokenAttachment", "Value": value}


def text_variable(value):
    return {"WFSerializationType": "WFTextTokenString", "Value": {
        "string": "\ufffc", "attachmentsByRange": {"{0, 1}": value},
    }}


def text_field(key, value):
    return {
        "WFItemType": 0,
        "WFKey": {"WFSerializationType": "WFTextTokenString", "Value": {"string": key}},
        "WFValue": value,
    }


def message_trigger(word):
    return {
        "WFTriggerIdentifier": "WFMessageTrigger",
        "WFTriggerUUID": identifier("Message contains " + word),
        "WFTriggerSerializedParameters": {"WFMessageConditions": {
            "WFSerializationType": "WFContentPredicateTableTemplate",
            "Value": {"WFActionParameterFilterPrefix": 1, "WFContentPredicateBoundedDate": False,
                      "WFActionParameterFilterTemplates": [
                          {"Property": "Message", "Operator": 1, "Removable": False, "Values": {"Text": word}},
                      ]},
        }},
    }


def match_body(pattern, name):
    return action("text.match", WFMatchTextPattern=pattern, text=text_variable(output("Message body")), UUID=identifier(name))


def value_condition(branch, input_value, condition):
    return action("conditional", GroupingIdentifier=branch, WFControlFlowMode=0, WFCondition=condition,
                  WFInput={"Type": "Variable", "Variable": variable(input_value)})


def unique_match(name, pattern, fallback):
    matches = name + " matches"
    other = name + " alternative"
    candidates = {"Type": "Variable", "VariableName": matches}
    branch = identifier(other)
    count = name + " count"
    return [
        match_body(pattern, matches),
        action("setvariable", WFVariableName=matches, WFInput=variable(output(matches))),
        value_condition(branch, output(matches), 101),
        match_body(fallback, other),
        action("setvariable", WFVariableName=matches, WFInput=variable(output(other))),
        action("conditional", GroupingIdentifier=branch, WFControlFlowMode=2),
        action("count", WFCountType="Items", Input=variable(candidates), UUID=identifier(count)),
        action("conditional", GroupingIdentifier=identifier(name + " branch"), WFControlFlowMode=0, WFCondition=4,
               WFInput={"Type": "Variable", "Variable": variable(output(count))}, WFNumberValue=1),
        action("text.match.getgroup", WFGroupIndex=1, WFGetGroupType="Group At Index",
               matches=variable(candidates), UUID=identifier(name)),
    ]


def replace_text(source, name, pattern, replacement):
    return action("text.replace", WFInput=text_variable(output(source)), WFReplaceTextRegularExpression=True,
                  WFReplaceTextFind=pattern, WFReplaceTextReplace=replacement, UUID=identifier(name))


def end_match(name):
    branch = identifier(name + " branch")
    return [action("conditional", GroupingIdentifier=branch, WFControlFlowMode=1),
            action("nothing"), action("conditional", GroupingIdentifier=branch, WFControlFlowMode=2)]


def workflow():
    body = identifier("Incoming message or supplied text")
    message = {"Type": "TriggerOutput", "TriggerIdentifier": "WFMessageTrigger",
               "Aggrandizements": [{"Type": "WFPropertyVariableAggrandizement", "PropertyName": "Content"}]}
    update = identifier("Open shortcut update")
    fields = [
        text_field("kind", {"WFSerializationType": "WFTextTokenString", "Value": {"string": "pipi.sms.pickup"}}),
        text_field("station", text_variable(output("Station"))),
        text_field("pickupCode", text_variable(output("Display code"))),
        text_field("pickupLocation", text_variable(output("Display location"))),
    ]
    save_card = {
        "WFWorkflowActionIdentifier": "com.scripting.ios.RunScriptIntent",
        "WFWorkflowActionParameters": {
            "script": {"identifier": "Pipi Deliveries", "title": {"key": "派派助手"},
                       "subtitle": {"key": "派派助手"}, "symbol": {"systemName": "cat.fill"}},
            "AppIntentDescriptor": {"TeamIdentifier": "58P5F4LJ36", "BundleIdentifier": "com.scripting.ios",
                                    "Name": "Scripting", "AppIntentIdentifier": "RunScriptIntent"},
            "parameter": variable(output("Pickup card")),
            "texts": "pipi.sms.pickup@2",
            "UUID": identifier("Result"),
        },
    }
    return {
        "WFWorkflowName": "Pipi SMS",
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 3679049983, "WFWorkflowIconGlyphNumber": 61812},
        "WFWorkflowClientVersion": "5114.0.6.204",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowInputContentItemClasses": ["WFStringContentItem"],
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowTriggers": [message_trigger(word) for word in MESSAGE_KEYWORDS],
        "WFWorkflowTypes": [],
        "WFWorkflowActions": [
            action("conditional", GroupingIdentifier=body, WFControlFlowMode=0, WFCondition=100,
                   WFInput={"Type": "Variable", "Variable": variable(message)}),
            action("gettext", WFTextActionText=text_variable(message)),
            action("conditional", GroupingIdentifier=body, WFControlFlowMode=1),
            action("gettext", WFTextActionText=text_variable({"Type": "ExtensionInput"})),
            action("conditional", GroupingIdentifier=body, WFControlFlowMode=2, UUID=identifier("Message body")),
            match_body(PARCEL_CONTEXT, "Parcel context"),
            value_condition(identifier("Require parcel context"), output("Parcel context"), 101),
            action("exit"),
            action("conditional", GroupingIdentifier=identifier("Require parcel context"), WFControlFlowMode=2),
            *unique_match("Pickup code", PICKUP_CODE, REFERENCE_CODE),
            replace_text("Pickup code", "Trimmed code", r"\A\s+|\s+\z", ""),
            replace_text("Trimmed code", "Display code", r"(?<=\d)[,、](?=\d)", "-"),
            # V8 also matches the status "他人签收" and the single "站" in "已到站，".
            # Only a location can be saved to the pickup card.
            *unique_match("Pickup location", PICKUP_LOCATION, REFERENCE_LOCATION),
            replace_text("Pickup location", "Unquoted location", r'\A\s*[「“"]|[」”"]\s*\z', ""),
            replace_text("Unquoted location", "Display location", r"\A\s*[（(]\s*([^（）()]+?)\s*[）)]\s*\z", "$1"),
            match_body(SENDER, "Station"),
            action("dictionary", WFItems={"WFSerializationType": "WFDictionaryFieldValue",
                                          "Value": {"WFDictionaryFieldValueItems": fields}},
                   UUID=identifier("Pickup card")),
            save_card,
            action("text.match", WFMatchTextPattern=UPDATE_LINK, WFMatchTextCaseSensitive=True,
                   text=text_variable(output("Result")), UUID=identifier("Update link")),
            action("count", WFCountType="Items", Input=variable(output("Update link")), UUID=identifier("URL count")),
            action("conditional", GroupingIdentifier=update, WFControlFlowMode=0, WFCondition=4,
                   WFInput={"Type": "Variable", "Variable": variable(output("URL count"))}, WFNumberValue=1),
            action("openurl", WFInput=variable(output("Update link"))),
            action("nothing"),
            action("conditional", GroupingIdentifier=update, WFControlFlowMode=1),
            action("gettext", WFTextActionText=text_variable(output("Result"))),
            action("conditional", GroupingIdentifier=update, WFControlFlowMode=2),
            *end_match("Pickup location"),
            *end_match("Pickup code"),
        ],
    }


if __name__ == "__main__":
    destination = Path(__file__).resolve().with_name("Pipi SMS.shortcut")
    with tempfile.TemporaryDirectory() as temp:
        unsigned = Path(temp) / "Pipi SMS.shortcut"
        signed = Path(temp) / "Signed.shortcut"
        unsigned.write_bytes(plistlib.dumps(workflow(), fmt=plistlib.FMT_BINARY))
        subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", unsigned,
                        "--output", signed], check=True)
        destination.write_bytes(signed.read_bytes())
