// 表单页（presentation: "formSheet"）里给键盘让位。KeyboardAvoidingView 按自己在父视图里的位置算，不知道表单页离
// 屏幕顶还有一截，让出来的总差那一截。表单页贴着屏幕底，键盘盖住多高就让多高。
//
// 只动自己这一层，不用 LayoutAnimation：那个作用在下一次排版上，不分是谁的。
import { useEffect, useState, type ReactNode } from "react";
import { Animated, Dimensions, Keyboard, Platform, type StyleProp, type ViewStyle } from "react-native";

export function SheetKeyboardView({ style, children }: { style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const [covered] = useState(() => new Animated.Value(0));
  useEffect(() => {
    // 安卓的窗口自己会跟着键盘缩。
    if (Platform.OS !== "ios") return;
    const sub = Keyboard.addListener("keyboardWillChangeFrame", ({ endCoordinates, duration }) => {
      Animated.timing(covered, {
        toValue: Math.max(0, Dimensions.get("window").height - endCoordinates.screenY),
        duration,
        useNativeDriver: false, // 内边距是排版属性，原生驱动动不了
      }).start();
    });
    return () => sub.remove();
  }, [covered]);
  return <Animated.View style={[{ flex: 1, paddingBottom: covered }, style]}>{children}</Animated.View>;
}
