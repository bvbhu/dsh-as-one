/**
 * 设置页下拉的空值选项（2027-01-01 用户报「压缩摘要无法清空」）。
 *
 * 根因：`SettingsSelect` 只在隐藏的原生 `<select>` 里渲染了 `<option value="">`，
 * 而用户点开的 portal 弹层遍历的是 `props.options` —— 空值不在里面，所以
 * 「跟随会话当前模型 / 不重路由 / 未选择」这些选项永远点不到。
 */
import { describe, expect, it } from "vitest";
import { selectItems } from "../panel-ui/components/SettingsSelect.js";

describe("selectItems：弹层候选项必须包含空值选项", () => {
  it("带 emptyLabel 时把空值选项排在最前", () => {
    const items = selectItems(
      [
        { value: "compact", label: "压缩专用(compact)" },
        { value: "free", label: "Free(free)" },
      ],
      "跟随会话当前模型",
    );
    expect(items[0]).toEqual({ value: "", label: "跟随会话当前模型" });
    expect(items.map((o) => o.value)).toEqual(["", "compact", "free"]);
  });

  it("不带 emptyLabel 时不凭空增加空选项", () => {
    const items = selectItems([{ value: "a", label: "A" }]);
    expect(items.map((o) => o.value)).toEqual(["a"]);
  });

  it("调用方已自带空值选项时不重复添加", () => {
    const items = selectItems(
      [
        { value: "", label: "自定义空项" },
        { value: "a", label: "A" },
      ],
      "跟随会话当前模型",
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ value: "", label: "自定义空项" });
  });

  it("不修改传入数组（返回新数组）", () => {
    const options = [{ value: "a", label: "A" }] as const;
    const items = selectItems(options, "未选择");
    expect(items).toHaveLength(2);
    expect(options).toHaveLength(1);
  });
});
