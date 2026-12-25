import test from "node:test";
import assert from "node:assert/strict";
import {label} from "../src/label.mjs";
test("existing greeting",()=>assert.equal(label("Tom"),"Hello Tom"));
