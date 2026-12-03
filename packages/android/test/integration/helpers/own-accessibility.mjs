import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// 仅供自有 Android 集成验收使用；通过公开 Settings UI 操作 Nexum Link 主服务。
// 不改变其他服务、不写 secure settings、不记录页面文本或完整 Tree。
const serviceApp = "com.nexum.mobile.companion";
export const ownAccessibilityService = `${serviceApp}/${serviceApp}.MobileAccessibilityService`;
const ownService = ownAccessibilityService;
const serviceName = "Nexum Link";
const settingsPackages = new Set([
  "com.android.settings",
  "com.android.permissioncontroller",
  "android",
]);

const all = (tree) => tree.flatMap((item) => [item, ...all(item.children)]);
const ref = (view, target) => ({
  nodeId: target.id,
  observationId: view.observationId,
});
const visible = (item) =>
  item.visible &&
  item.enabled &&
  item.bounds?.width > 0 &&
  item.bounds?.height > 0;
const settingNode = (item) =>
  settingsPackages.has(item.native?.packageName) && visible(item);
const label = (item) => (item.text || item.label || "").trim();

function paths(tree, ancestors = []) {
  return tree.flatMap((item) => {
    const path = [...ancestors, item];
    return [{ item, path }, ...paths(item.children, path)];
  });
}

function closestClickable(path) {
  return [...path].reverse().find((item) => visible(item) && item.clickable);
}

async function eventually(read, matches, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (matches(result)) return result;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(message);
}

const sameServices = (left, right) => left.join("\n") === right.join("\n");

export function createOwnAccessibility({
  runner,
  serial,
  getAdbSession,
  context,
  getOperation,
}) {
  const enabledServices = async () => {
    const raw = (
      await runner.shell(
        serial,
        ["settings", "get", "secure", "enabled_accessibility_services"],
        context("read-accessibility-services"),
      )
    )
      .toString()
      .trim();
    if (!raw || raw === "null") return [];
    return [...new Set(raw.split(":"))]
      .map((component) => {
        assert.ok(
          /^[A-Za-z][A-Za-z0-9_.]*\/\.?[A-Za-z][A-Za-z0-9_.$]*$/.test(
            component,
          ),
          "Accessibility authorization must contain valid component names",
        );
        const [packageName, className] = component.split("/");
        return `${packageName}/${className.startsWith(".") ? packageName : ""}${className}`;
      })
      .sort();
  };

  function serviceListRow(view) {
    const matches = paths(view.tree).filter(
      ({ item }) => settingNode(item) && label(item) === serviceName,
    );
    assert.ok(
      matches.length <= 1,
      "Settings must not show ambiguous Nexum service titles",
    );
    return matches[0] ? closestClickable(matches[0].path) : undefined;
  }

  function mainServiceSwitch(view) {
    const matches = paths(view.tree).filter(
      ({ item }) =>
        settingNode(item) &&
        item.resourceId === "com.android.settings:id/switch_text" &&
        /^(?:使用[“"「『]?Nexum Link[”"」』]?|Use [“"「『]?Nexum Link[”"」』]?)$/i.test(
          label(item),
        ),
    );
    assert.ok(
      matches.length <= 1,
      "Own main service label must be unambiguous",
    );
    if (matches.length === 0) return undefined;
    const row = closestClickable(matches[0].path);
    assert.ok(row, "Own main service row must be clickable");
    const widgets = all([row]).filter(
      (item) => item.resourceId === "android:id/switch_widget" && visible(item),
    );
    // 只接受主服务文字所在行内的唯一控件；绝不回退到快捷方式开关。
    assert.equal(
      widgets.length,
      1,
      "Own main service row must contain one switch",
    );
    assert.equal(typeof widgets[0].checked, "boolean");
    return { row, checked: widgets[0].checked };
  }

  function confirmationButton(view, enabled) {
    const nodes = all(view.tree);
    const ownDialog = nodes.some(
      (item) => settingNode(item) && label(item).includes(serviceName),
    );
    if (!ownDialog) return undefined;
    const accepted = enabled
      ? /^(?:允许|启用|开启|打开|Allow|Enable|Turn on)$/i
      : /^(?:停止|关闭|停用|Stop|Disable|Turn off)$/i;
    const matches = paths(view.tree).filter(
      ({ item }) =>
        settingNode(item) &&
        accepted.test(label(item)) &&
        (item.resourceId === "android:id/button1" ||
          item.resourceId === "android:id/button2" ||
          (enabled &&
            item.resourceId ===
              "com.android.settings:id/permission_enable_allow_button") ||
          item.className?.endsWith("Button")),
    );
    assert.ok(
      matches.length <= 1,
      "Own service confirmation must be unambiguous",
    );
    return matches[0] ? closestClickable(matches[0].path) : undefined;
  }

  function settingsStructure(view, page, enabled, mainSwitchChecked) {
    const nodes = all(view.tree);
    const knownButtons = new Set([
      "android:id/button1",
      "android:id/button2",
      "com.android.settings:id/permission_enable_allow_button",
    ]);
    return {
      event: "accessibility-settings-structure",
      operation: getOperation(),
      desiredEnabled: enabled,
      page,
      ...(typeof mainSwitchChecked === "boolean" ? { mainSwitchChecked } : {}),
      nodeCount: nodes.length,
      visibleSettingsNodeCount: nodes.filter(settingNode).length,
      ownTitleCount: nodes.filter(
        (item) => settingNode(item) && label(item) === serviceName,
      ).length,
      ownSwitchLabelCount: nodes.filter(
        (item) =>
          settingNode(item) &&
          item.resourceId === "com.android.settings:id/switch_text" &&
          label(item).includes(serviceName),
      ).length,
      confirmationButtons: nodes
        .filter((item) => knownButtons.has(item.resourceId))
        .map((item) => ({
          resourceId: item.resourceId,
          className: item.className,
          clickable: item.clickable,
          enabled: item.enabled,
          visible: item.visible,
        })),
    };
  }

  function settingsPage(view, enabled) {
    // 详情页与确认框也可能显示同名标题；必须先识别它们，再识别列表项。
    const confirmation = confirmationButton(view, enabled);
    if (confirmation) return { kind: "confirmation", target: confirmation };
    const nodes = all(view.tree);
    if (
      nodes.some(
        (item) => settingNode(item) && label(item).includes(serviceName),
      ) &&
      nodes.some(
        (item) =>
          settingNode(item) &&
          (item.resourceId === "android:id/alertTitle" ||
            item.resourceId ===
              "com.android.settings:id/permission_enable_allow_button" ||
            item.resourceId === "android:id/button1" ||
            item.resourceId === "android:id/button2"),
      )
    )
      return { kind: "unknown-confirmation" };
    const main = mainServiceSwitch(view);
    if (main)
      return { kind: "details", target: main.row, checked: main.checked };
    const row = serviceListRow(view);
    if (row) return { kind: "list", target: row };
    return { kind: "unknown" };
  }

  async function tapObservedSettings(view, target, name) {
    try {
      const result = await getAdbSession().tapNode(
        ref(view, target),
        context(name),
      );
      assert.equal(result.status, "completed");
      return true;
    } catch (error) {
      if (
        error.code === "MOBILE_STALE_OBSERVATION" &&
        error.effect === "no_effect"
      )
        return false;
      throw error;
    }
  }

  async function setOwnServiceEnabled(enabled) {
    const services = await enabledServices();
    if (services.includes(ownService) === enabled) return;
    await runner.shell(
      serial,
      [
        "am",
        "start",
        "-W",
        "-f",
        "0x10008000",
        "-a",
        "android.settings.ACCESSIBILITY_SETTINGS",
      ],
      context("open-public-accessibility-settings"),
      true,
    );
    const timeout = Date.now() + 20_000;
    let navigationSent = false;
    let toggleSent = false;
    let confirmationSent = false;
    let staleAttempts = 0;
    let lastStructure;
    do {
      if ((await enabledServices()).includes(ownService) === enabled) return;
      const view = await getAdbSession().observe(
        context("inspect-own-settings-page"),
      );
      let page;
      try {
        page = settingsPage(view, enabled);
      } catch (error) {
        console.error(
          JSON.stringify(settingsStructure(view, "invalid", enabled)),
        );
        throw error;
      }
      const structure = JSON.stringify(
        settingsStructure(view, page.kind, enabled, page.checked),
      );
      if (structure !== lastStructure) {
        console.error(structure);
        lastStructure = structure;
      }
      let target;
      let action;
      if (page.kind === "list" && !navigationSent) {
        target = page.target;
        action = "open-own-service-details";
      } else if (
        page.kind === "details" &&
        !toggleSent &&
        page.checked !== enabled
      ) {
        target = page.target;
        action = enabled
          ? "enable-own-main-service"
          : "disable-own-main-service";
      } else if (page.kind === "confirmation" && !confirmationSent) {
        target = page.target;
        action = enabled
          ? "confirm-own-service-allow"
          : "confirm-own-service-stop";
      }
      if (target) {
        const dispatched = await tapObservedSettings(view, target, action);
        if (!dispatched) {
          staleAttempts++;
          assert.ok(
            staleAttempts <= 4,
            "Settings must settle before an action can be dispatched",
          );
        } else if (action === "open-own-service-details") navigationSent = true;
        else if (page.kind === "details") toggleSent = true;
        else confirmationSent = true;
      }
      await delay(100);
    } while (Date.now() < timeout);
    assert.fail(
      "Own service authorization did not change through known public Settings UI",
    );
  }

  async function restoreOriginalAuthorization(originalServices) {
    assert.ok(
      originalServices.includes(ownService),
      "Restore may only re-enable an originally authorized Nexum service",
    );
    const otherServices = (services) =>
      services.filter((component) => component !== ownService);
    const before = await enabledServices();
    assert.ok(
      sameServices(otherServices(before), otherServices(originalServices)),
      "Other accessibility service authorizations must be unchanged before restoring Nexum",
    );
    const enabledThroughSettings = !before.includes(ownService);
    if (enabledThroughSettings) await setOwnServiceEnabled(true);
    await eventually(
      enabledServices,
      (services) => {
        assert.ok(
          sameServices(
            otherServices(services),
            otherServices(originalServices),
          ),
          "Restoration must preserve every other accessibility authorization",
        );
        return sameServices(services, originalServices);
      },
      "The complete original accessibility authorization set must be restored",
    );
    return { enabledThroughSettings, originalAuthorizationRestored: true };
  }

  return {
    enabledServices,
    setOwnServiceEnabled,
    restoreOriginalAuthorization,
  };
}
