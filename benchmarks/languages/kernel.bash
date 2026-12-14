#!/bin/bash
# Pure shell lower-bound search. Text transport, numeric array slots, same
# synthetic keys/values as the native fixture. This is not compiled code.
set -e
i=0
while read -r a b; do
    keys[i]="$a"; values[i]="$b"; i=$((i+1))
done < "$1"
[[ "$i" == 54888 ]]
i=0
while read -r k; do
    req[i]="$k"; i=$((i+1))
done < "$2"
[[ "$i" == 2048 ]]
readone(){
    lo=0; hi=54888
    while ((lo<hi)); do
        mid=$((lo+(hi-lo)/2))
        if ((keys[mid]<k)); then lo=$((mid+1)); else hi=$mid; fi
    done
    if ((lo<54888 && keys[lo]==k)); then value=${values[lo]}; else value=0; fi
}
k=${req[0]}; readone
printf 'ready %s\n' "$value"
while read -r command; do
    sum=0
    case "$command" in
        binary)
            for ((i=0;i<2048;i++)); do
                k=${req[i]}; readone
                sum=$((sum+value*(i+1)))
            done ;;
        ping) ;;
        *) exit 3 ;;
    esac
    printf '%s\n' "$sum"
done
