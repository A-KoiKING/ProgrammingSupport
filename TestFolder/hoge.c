#include <stdio.h>
#include <stdbool.h>
#include <string.h>

// ユーザー定義関数（void型・引数あり関数の確認用）
void greet(void) {
    printf("Welcome to C programming!\n");
}

int add(int a, int b);

int main(void) {
    // 基本型・複合型・配列・ポインタ（型キーワード / 変数名の両方で確認可能）
    int age = 20;
    unsigned int count = 3;
    long total = 1000L;
    float pi_float = 3.14f;
    double pi_double = 3.14159;
    char letter = 'A';
    bool is_valid = true;

    int scores[] = {80, 90, 100};
    char message[] = "Hello, World!";
    int *ptr = &age;

    // 標準関数の確認（stdio.h / string.h）
    greet();
    printf("%s (length: %zu)\n", message, strlen(message));
    printf("sum = %d, *ptr = %d\n", add(10, 20), *ptr);

    // 条件分岐（if / else / 三項演算子 ?:）
    if (is_valid && age >= 20) {
        printf("Adult (count=%u, total=%ld)\n", count, total);
    } else {
        printf("Minor\n");
    }

    const char *rank = (scores[2] >= 90) ? "S" : "A";
    printf("Rank: %s, Letter: %c, PI: %.2f / %.5f\n", rank, letter, pi_float, pi_double);

    // switch / case / default / break
    switch (age) {
        case 20:
            printf("You are 20 years old.\n");
            break;
        default:
            printf("Age is not 20.\n");
            break;
    }

    // ループ構文（for / while / do-while / continue）
    for (int i = 0; i < 3; i++) {
        if (i == 1) {
            continue;
        }
        printf("scores[%d] = %d\n", i, scores[i]);
    }

    int n = 0;
    while (n < 2) {
        n++;
    }

    do {
        n--;
    } while (n > 0);

    /*
        複数行コメントの確認用ブロック
        printf("This line is not executed!\n");
    */

    /* 単一行ブロックコメントの確認 */

    // --- エラーヒント機能の確認用（先頭の // を外して確認） ---
    // int missing_semicolon = 10
    // int wrong_colon = 20:

    return 0;
}

int add(int x, int y) {
    return x + y;
}