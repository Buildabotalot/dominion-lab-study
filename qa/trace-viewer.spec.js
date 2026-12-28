import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { ModelRuntime } from "../app/src/model-runtime.js";
import { MockTransport } from "../app/src/mock-provider.js";
import { KINGDOMS } from "../app/src/cards.js";
import { publisher } from "../app/scripts/trace-viewer.js";

test("file replay shows executed plays and buys through the cursor and uses the viewport",async({page})=>{
  const tmp=await mkdtemp(path.join(tmpdir(),"dominion-browser-replay-"));
  try{
    const data=path.join(tmp,"data"), out=path.join(tmp,"viewer");
    const rt=await ModelRuntime.open(path.join(data,"game-01"),{kingdom:KINGDOMS[0],seed:"offline-ui",
      transports:[new MockTransport("money"),new MockTransport("money")]});
    let steps;
    try{await rt.run();steps=rt.snapshot().trace;}finally{await rt.close();}
    const update=await publisher(data,out); await update();
    const purchase=steps.findIndex(s=>s.kind==="buy" && s.choices[0] in s.observation.supply);
    expect(purchase).toBeGreaterThan(0);
    const errors=[];page.on("pageerror",e=>errors.push(e.message));
    await page.setViewportSize({width:1463,height:990});
    await page.goto(pathToFileURL(path.join(out,"index.html")).href);
    await expect(page.locator("#viewer")).toBeVisible();
    await page.locator("#turns").selectOption(String(steps[purchase].turn));
    await expect(page.locator("#bought")).toContainText(steps[purchase].choices[0]);
    await page.locator("#bought .action-card").first().click();
    await expect(page.locator("#slider")).toHaveValue(String(purchase+1));
    await page.locator("#prev").click();await expect(page.locator("#bought")).toContainText("No purchase yet");
    await expect(page.locator("#played .action-card").first()).toBeVisible();
    const board=await page.locator(".board").boundingBox();
    expect(board.y+board.height).toBeGreaterThanOrEqual(960);
    await page.locator("#base").click();
    await page.getByRole("button",{name:/^Province, /}).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");await expect(page.getByRole("dialog")).toBeHidden();
    await page.setViewportSize({width:390,height:844});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.locator("#nextTurn").click();await expect(page.locator("#recapTitle")).toHaveText("Turn "+(steps[purchase].turn+1));
    expect(errors).toEqual([]);
  }finally{await rm(tmp,{recursive:true,force:true});}
});
