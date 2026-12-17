#include <stdio.h>

int main(void){
    int age = 20;
    double pi = 3.14;
    char letter = 'A';

    if(age >= 20){
        printf("%d years old.\npi = %f \n", age, pi);
    }
    else{
        printf("Goodbye World!\n");
    }
    
    return 0;
}
