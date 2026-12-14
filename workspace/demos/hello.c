/* C 语言示例：gcc（Windows exe）/ zig-linux-x64（交叉编译 Linux ELF）均可用此文件 */
#include <stdio.h>

int main(void) {
    printf("Hello, C! (GCC %d.%d.%d)\n", __GNUC__, __GNUC_MINOR__, __GNUC_PATCHLEVEL__);
    printf("中文输出测试：你好，Web Studio！\n");
    int sum = 0;
    for (int i = 1; i <= 100; i++) sum += i;
    printf("1+2+...+100 = %d\n", sum);
    return 0;
}
