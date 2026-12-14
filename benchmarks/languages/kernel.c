// Read-only lookup microbenchmark; accepts only run.py's synthetic fixture.
#include <stdint.h>
#include <inttypes.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

enum { ROWS=54888, QUERIES=65536, SLOTS=131072 };
typedef struct { uint64_t key, value; } Entry;
_Static_assert(sizeof(Entry) == 16, "expected a two-word record");
static Entry rows[ROWS], table[SLOTS];
static uint64_t requests[QUERIES];

static inline size_t slot(uint64_t k) {
    return ((k * UINT64_C(2654435761)) & UINT64_C(0xffffffff)) >> 15;
}
static inline uint64_t indexed(uint64_t k) {
    size_t i=slot(k);
    while(table[i].key) {
        if(table[i].key==k) return table[i].value;
        i=(i+1)&(SLOTS-1);
    }
    return 0;
}
static inline uint64_t ordered(uint64_t k) {
    size_t low=0, high=ROWS;
    while(low<high) {
        size_t mid=low+(high-low)/2;
        if(rows[mid].key<k) low=mid+1; else high=mid;
    }
    return low<ROWS && rows[low].key==k ? rows[low].value : 0;
}
int main(int argc, char **argv) {
    if(argc!=2) return 1;
    FILE *f=fopen(argv[1],"rb");
    if(!f || fread(rows,sizeof(Entry),ROWS,f)!=ROWS ||
       fread(requests,sizeof(uint64_t),QUERIES,f)!=QUERIES || fgetc(f)!=EOF) return 2;
    fclose(f);
    for(size_t i=0;i<ROWS;i++) {
        size_t j=slot(rows[i].key);
        while(table[j].key) j=(j+1)&(SLOTS-1);
        table[j]=rows[i];
    }
    printf("ready %"PRIu64"\n",ordered(requests[0]));fflush(stdout);
    char buf[32];
    while(fgets(buf,sizeof(buf),stdin)) {
        uint64_t sum=0;
        if(!strcmp(buf,"binary\n")){
            for(size_t i=0;i<QUERIES;i++) sum+=ordered(requests[i])*(i+1);
        } else if(!strcmp(buf,"hash\n")){
            for(size_t i=0;i<QUERIES;i++) sum+=indexed(requests[i])*(i+1);
        } else if(strcmp(buf,"ping\n")) return 3;
        printf("%"PRIu64"\n",sum);fflush(stdout);
    }
}
