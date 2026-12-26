import assert from "node:assert/strict";
import { cainiaoAllTraceDetails } from "../services/platform-parcel-data";

const matched = cainiaoAllTraceDetails({
  result: [
    {
      mailNo: "YTOTHER999",
      packageItems: [{ goodsName: "Wrong parcel", itemPic: "https://img.alicdn.com/wrong.jpg" }],
    },
    {
      mailNo: "YT1234567890",
      packageItems: [{
        goodsName: "Synthetic keyboard",
        itemPic: "https://evil.example/bad.jpg",
        allPicUrl: "//img.alicdn.com/good.jpg",
      }],
    },
  ],
}, "YT1234567890");
assert.deepEqual(matched, {
  source: "cainiao",
  waybill: "YT1234567890",
  title: "Synthetic keyboard",
  productImageURL: "https://img.alicdn.com/good.jpg",
});

const signed = cainiaoAllTraceDetails({
  mail_no: "sf 000012345",
  packageItems: [{ goodsName: "Synthetic mouse", itemPic: "https://img.alicdn.com/bad.jpg?token=synthetic" }],
}, "SF000012345");
assert.deepEqual(signed, {
  source: "cainiao",
  waybill: "SF000012345",
  title: "Synthetic mouse",
});

console.log("cainiao alltrace fallback: exact waybill match and allowlist passed");
