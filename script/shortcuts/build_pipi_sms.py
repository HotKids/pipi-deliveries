"""Build the signed native Pipi SMS shortcut on macOS with python3 build_pipi_sms.py."""

import plistlib
import subprocess
import tempfile
import uuid
from pathlib import Path


PICKUP = (
    r"\A\s*【(欢猫驿站|菜鸟驿站)】[^凭【\r\n]*凭[ \t]*(?:取件码[ \t]*[:：]?[ \t]*)?"
    r"([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)[ \t]*到[ \t]*"
    r"([^凭【，。；,;\r\n]+?)[ \t]*取(?:您的快递|件)[。！!.]?\s*\z"
)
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


def group(index, name):
    return action("text.match.getgroup", WFGroupIndex=index, WFGetGroupType="Group At Index",
                  matches=variable(output("Matches")), UUID=identifier(name))


def workflow():
    branch = identifier("Unique pickup")
    update = identifier("Open shortcut update")
    fields = [
        text_field("kind", {"WFSerializationType": "WFTextTokenString", "Value": {"string": "pipi.sms.pickup"}}),
        text_field("station", text_variable(output("Station"))),
        text_field("pickupCode", text_variable(output("Pickup code"))),
        text_field("pickupLocation", text_variable(output("Pickup location"))),
    ]
    save_card = {
        "WFWorkflowActionIdentifier": "com.scripting.ios.RunScriptIntent",
        "WFWorkflowActionParameters": {
            "script": {"identifier": "Pipi Deliveries", "title": {"key": "派派助手"},
                       "subtitle": {"key": "派派助手"}, "symbol": {"systemName": "cat.fill"}},
            "AppIntentDescriptor": {"TeamIdentifier": "58P5F4LJ36", "BundleIdentifier": "com.scripting.ios",
                                    "Name": "Scripting", "AppIntentIdentifier": "RunScriptIntent"},
            "parameter": variable(output("Pickup card")),
            "texts": "pipi.sms.pickup@1",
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
        "WFWorkflowTypes": [],
        "WFWorkflowActions": [
            action("text.match", WFMatchTextPattern=PICKUP, text=text_variable({"Type": "ExtensionInput"}),
                   UUID=identifier("Matches")),
            action("count", WFCountType="Items", Input=variable(output("Matches")), UUID=identifier("Count")),
            action("conditional", GroupingIdentifier=branch, WFControlFlowMode=0, WFCondition=4,
                   WFInput={"Type": "Variable", "Variable": variable(output("Count"))}, WFNumberValue=1),
            group(1, "Station"),
            group(2, "Pickup code"),
            group(3, "Pickup location"),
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
            action("conditional", GroupingIdentifier=branch, WFControlFlowMode=1),
            action("nothing"),
            action("conditional", GroupingIdentifier=branch, WFControlFlowMode=2),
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
