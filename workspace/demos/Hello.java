/** Java 示例：javac 编译后 java 运行主类（文件名须与 public 类名一致） */
public class Hello {
    public static void main(String[] args) {
        System.out.println("Hello, Java! (" + System.getProperty("java.version") + ")");
        System.out.println("运行时 JDK: " + System.getProperty("java.home"));
        System.out.println("中文输出测试：你好，Web Studio！");
        for (int i = 1; i <= 3; i++) {
            System.out.printf("第 %d 次循环%n", i);
        }
    }
}
